/**
 * GLM 客户端模型回调。
 *
 * Stagehand 内置模型只支持五家厂商且没有自定义 base URL，所以按官方
 * "bring-your-own-LLM callback" 的方式接入智谱 GLM：Stagehand 每次需要
 * 模型时调用 generate()，这里把请求转发给 GLM 的 OpenAI 兼容接口，再把
 * 结果按 Stagehand 要的格式返回。
 *
 * 换 key、换模型、换端点只需要改这里的选项或环境变量。
 */
import type { ClientLLM } from "@browserbasehq/stagehand";

type Generate = ClientLLM["generate"];
type Params = Parameters<Generate>[0];

type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

type ChatMessage = {
  role: "system" | "user" | "assistant";
  content: string | ChatContentPart[];
};

type TokenUsage = { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };

export type GlmExchange = {
  messages: ChatMessage[];
  extra: Record<string, unknown>;
  status: number;
  /** 服务商返回的原始文本 */
  raw: string;
  durationMs: number;
};

export type GlmOptions = {
  apiKey: string;
  /** OpenAI 兼容端点，不含 /chat/completions */
  baseUrl?: string;
  model?: string;
  /** 是否开启思考过程；不传则用服务商默认 */
  thinking?: "enabled" | "disabled";
  timeoutMs?: number;
  /** 每次请求的原始内容，用于落盘排查 */
  onExchange?: (exchange: GlmExchange) => void;
  log?: (line: string) => void;
};

export type GlmStats = {
  calls: number;
  retries: number;
  inputTokens: number;
  outputTokens: number;
};

const DEFAULT_BASE_URL = "https://open.bigmodel.cn/api/coding/paas/v4";
const DEFAULT_MODEL = "glm-5.4";
const MAX_ATTEMPTS = 5;

class GlmHttpError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
  ) {
    super(`GLM HTTP ${status}: ${body.slice(0, 600)}`);
  }
}

class GlmNetworkError extends Error {}

/** 记录回调主动抛出的错误：调用方发现请求内容不对要中止，不能当成模型输出问题去重试 */
class GlmAbortError extends Error {}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 把 Stagehand 的内容块转成 chat/completions 的 content；纯文本时直接给字符串 */
function toChatContent(content: Params["messages"][number]["content"]): string | ChatContentPart[] {
  const blocks = Array.isArray(content) ? content : [content];
  const parts: ChatContentPart[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "text":
        parts.push({ type: "text", text: block.text });
        break;
      case "image":
        parts.push({
          type: "image_url",
          image_url: { url: `data:${block.mimeType};base64,${block.data}` },
        });
        break;
      case "tool_use":
        parts.push({ type: "text", text: `调用工具 ${block.name}，参数：${JSON.stringify(block.input)}` });
        break;
      case "tool_result": {
        const texts = block.content.flatMap((item) =>
          item.type === "text" ? [item.text] : [`（${item.type} 内容）`],
        );
        if (block.structuredContent) texts.push(JSON.stringify(block.structuredContent));
        parts.push({ type: "text", text: `工具结果${block.isError ? "（出错）" : ""}：${texts.join("\n")}` });
        break;
      }
    }
  }
  if (parts.every((part) => part.type === "text")) {
    return parts.map((part) => (part.type === "text" ? part.text : "")).join("\n");
  }
  return parts;
}

/** chat/completions 的 message.content 可能是字符串，也可能是分段数组 */
function responseText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === "object" && part.type === "text" ? String(part.text) : "",
      )
      .join("");
  }
  return "";
}

/** 从模型输出里取出 JSON，容忍 markdown 代码块和前后多余文字 */
function parseJson(text: string): unknown {
  let source = text.trim();
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(source);
  if (fenced) source = fenced[1].trim();
  try {
    return JSON.parse(source);
  } catch {
    // 继续尝试截取最外层大括号
  }
  const start = source.indexOf("{");
  const end = source.lastIndexOf("}");
  if (start >= 0 && end > start) {
    return JSON.parse(source.slice(start, end + 1));
  }
  throw new SyntaxError("输出中没有找到 JSON 对象");
}

function toUsage(usage: TokenUsage | undefined) {
  if (!usage) return undefined;
  const inputTokens = Number(usage.prompt_tokens ?? 0);
  const outputTokens = Number(usage.completion_tokens ?? 0);
  const totalTokens = Number(usage.total_tokens ?? inputTokens + outputTokens);
  if (![inputTokens, outputTokens, totalTokens].every((n) => Number.isFinite(n) && n >= 0)) {
    return undefined;
  }
  return {
    inputTokens: Math.round(inputTokens),
    outputTokens: Math.round(outputTokens),
    totalTokens: Math.round(totalTokens),
  };
}

export function createGlmGenerate(options: GlmOptions): { generate: Generate; stats: GlmStats } {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const model = options.model ?? DEFAULT_MODEL;
  const timeoutMs = options.timeoutMs ?? 180_000;
  const stats: GlmStats = { calls: 0, retries: 0, inputTokens: 0, outputTokens: 0 };
  const log = options.log ?? (() => undefined);

  async function chat(
    messages: ChatMessage[],
    extra: Record<string, unknown>,
  ): Promise<{ text: string; usage?: ReturnType<typeof toUsage> }> {
    const started = Date.now();
    let response: globalThis.Response;
    try {
      response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify({ model, messages, stream: false, ...extra }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new GlmNetworkError(
        `GLM 请求失败：${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
      );
    }
    const raw = await response.text();
    try {
      options.onExchange?.({ messages, extra, status: response.status, raw, durationMs: Date.now() - started });
    } catch (error) {
      throw new GlmAbortError(error instanceof Error ? error.message : String(error));
    }
    if (!response.ok) throw new GlmHttpError(response.status, raw);

    let parsed: {
      choices?: Array<{ message?: { content?: unknown }; finish_reason?: string | null }>;
      usage?: TokenUsage;
    };
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new GlmNetworkError(`GLM 返回的不是 JSON（HTTP ${response.status}）：${raw.slice(0, 600)}`);
    }
    const choice = parsed.choices?.[0];
    if (!choice) throw new GlmNetworkError(`GLM 没有返回 choices：${raw.slice(0, 600)}`);

    const usage = toUsage(parsed.usage);
    if (usage) {
      stats.inputTokens += usage.inputTokens;
      stats.outputTokens += usage.outputTokens;
    }
    return { text: responseText(choice.message?.content), usage };
  }

  async function generate(params: Params) {
    stats.calls += 1;
    const callNo = stats.calls;
    const started = Date.now();
    const responseFormat = params.responseFormat;
    const structured = responseFormat?.type === "json_schema";
    const schema = structured ? responseFormat.schema : undefined;
    // json_object 模式只适用于顶层是对象的 schema，且要求提示词里出现 "JSON" 字样
    const jsonMode = structured && (schema as { type?: string } | undefined)?.type === "object";
    const jsonInstruction = structured
      ? `你必须只输出一个 JSON 值（不要 markdown 代码块，不要任何解释或前后缀文字），并严格符合下面的 JSON Schema：\n${JSON.stringify(schema)}`
      : "";
    const system = [params.systemPrompt?.trim(), jsonInstruction].filter(Boolean).join("\n\n");
    const baseMessages: ChatMessage[] = [
      ...(system ? [{ role: "system" as const, content: system }] : []),
      ...params.messages.map((message) => ({
        role: message.role,
        content: toChatContent(message.content) as ChatMessage["content"],
      })),
    ];
    const extra: Record<string, unknown> = {
      ...(params.temperature === undefined ? {} : { temperature: params.temperature }),
      ...(params.stopSequences?.length ? { stop: params.stopSequences } : {}),
      ...(options.thinking ? { thinking: { type: options.thinking } } : {}),
      ...(jsonMode ? { response_format: { type: "json_object" } } : {}),
    };

    let activeExtra = extra;
    let messages = baseMessages;
    let text = "";
    let parseRetries = 0;
    let networkRetries = 0;

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      try {
        const reply = await chat(messages, activeExtra);
        text = reply.text;
        if (!structured) {
          log(`GLM #${callNo} 完成，${Date.now() - started}ms`);
          return { role: "assistant", content: { type: "text", text }, outputFormat: "text" } as const;
        }
        const structuredContent = parseJson(text);
        log(`GLM #${callNo} 完成（第 ${attempt} 次尝试，${Date.now() - started}ms）`);
        return {
          role: "assistant",
          content: { type: "text", text },
          outputFormat: "json_schema",
          structuredContent,
          ...(reply.usage ? { usage: reply.usage } : {}),
        } as const;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        if (error instanceof GlmAbortError) throw error;

        if (error instanceof GlmHttpError) {
          // 服务商不认某个可选参数：去掉后重试一次
          const dropThinking = "thinking" in activeExtra && /thinking/i.test(message);
          const dropFormat = "response_format" in activeExtra && /response_format|json_object/i.test(message);
          if (error.status === 400 && attempt === 1 && (dropThinking || dropFormat)) {
            activeExtra = { ...activeExtra };
            if (dropThinking) delete activeExtra.thinking;
            if (dropFormat) delete activeExtra.response_format;
            stats.retries += 1;
            log(`GLM #${callNo} 服务商不接受可选参数，去掉后重试`);
            continue;
          }
          if ((error.status === 429 || error.status >= 500) && networkRetries < 2) {
            networkRetries += 1;
            stats.retries += 1;
            await sleep(3_000 * networkRetries);
            log(`GLM #${callNo} HTTP ${error.status}，稍后重试`);
            continue;
          }
          throw error;
        }

        if (error instanceof GlmNetworkError) {
          if (networkRetries < 2) {
            networkRetries += 1;
            stats.retries += 1;
            await sleep(3_000 * networkRetries);
            log(`GLM #${callNo} 网络问题，稍后重试：${message.slice(0, 160)}`);
            continue;
          }
          throw error;
        }

        // 输出解析失败：把错误反馈给模型重来
        if (parseRetries < 2) {
          parseRetries += 1;
          stats.retries += 1;
          messages = [
            ...messages,
            { role: "assistant" as const, content: text },
            {
              role: "user" as const,
              content: `你上一次的输出无法解析：${message}。请重新输出，只输出符合上述 Schema 的 JSON。`,
            },
          ];
          log(`GLM #${callNo} 输出无法解析，要求模型重试：${message.slice(0, 160)}`);
          continue;
        }
        throw error;
      }
    }
    throw new Error(`GLM #${callNo} 多次尝试后仍失败`);
  }

  return { generate: generate as Generate, stats };
}
