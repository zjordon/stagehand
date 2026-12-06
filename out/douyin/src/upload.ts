/**
 * 原生调试协议（CDP）文件上传。
 *
 * SDK 的 locator.setInputFiles 会把文件读成 base64 传进扩展，单文件上限
 * 50 MiB。这里改为直接对标签页发 CDP 的 DOM.setFileInputFiles：文件由
 * Chrome 自己从磁盘读取，不经过脚本，没有大小限制。
 *
 * SDK 没有暴露原生协议通道，所以这里另开一条到该标签页的 WebSocket。
 * 要求 Chrome 和脚本在同一台机器上。
 */
import path from "node:path";

export type CdpTarget = {
  id: string;
  type: string;
  url: string;
  title: string;
  webSocketDebuggerUrl?: string;
};

export type ChromeVersion = {
  Browser: string;
  "Protocol-Version": string;
  webSocketDebuggerUrl: string;
};

export type FileMeta = { name: string; size: number; type: string };

async function fetchJson<T>(url: string): Promise<T> {
  let response: globalThis.Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
  } catch (error) {
    throw new Error(
      `连不上 Chrome 调试端口（${url}）：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!response.ok) throw new Error(`Chrome 调试端口返回 HTTP ${response.status}（${url}）`);
  return (await response.json()) as T;
}

export async function chromeVersion(cdpHttp: string): Promise<ChromeVersion> {
  return fetchJson<ChromeVersion>(`${cdpHttp}/json/version`);
}

export async function listTargets(cdpHttp: string): Promise<CdpTarget[]> {
  return fetchJson<CdpTarget[]>(`${cdpHttp}/json/list`);
}

/** 关闭标签页（Chrome 调试端点自带的接口） */
export async function closeTargets(cdpHttp: string, targetIds: string[]): Promise<void> {
  for (const targetId of targetIds) {
    await fetch(`${cdpHttp}/json/close/${targetId}`);
  }
}

export function chromeMajorVersion(version: ChromeVersion): number {
  const match = /Chrome\/(\d+)/.exec(version.Browser);
  if (!match) throw new Error(`无法识别 Chrome 版本：${version.Browser}`);
  return Number(match[1]);
}

export class CdpSession {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly listeners = new Map<string, Set<(params: unknown) => void>>();
  private closed = false;

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      let message: { id?: number; method?: string; params?: unknown; result?: unknown; error?: { message?: string } };
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (message.method && message.id === undefined) {
        for (const listener of this.listeners.get(message.method) ?? []) listener(message.params);
        return;
      }
      if (message.id === undefined) return;
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message ?? "CDP 调用失败"));
      else waiter.resolve(message.result);
    });
    socket.addEventListener("close", () => {
      this.closed = true;
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error("CDP 连接已关闭"));
      }
      this.pending.clear();
    });
  }

  static async connect(webSocketDebuggerUrl: string): Promise<CdpSession> {
    const socket = new WebSocket(webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener(
        "error",
        () => reject(new Error(`无法连接到调试地址 ${webSocketDebuggerUrl}`)),
        { once: true },
      );
    });
    return new CdpSession(socket);
  }

  async send<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.closed) throw new Error("CDP 连接已关闭");
    const id = this.nextId++;
    this.socket.send(JSON.stringify({ id, method, params }));
    return (await new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject });
    })) as T;
  }

  close(): void {
    if (!this.closed) this.socket.close();
  }

  /** 订阅一条协议事件，返回取消订阅函数 */
  on<T = Record<string, unknown>>(method: string, listener: (params: T) => void): () => void {
    const set = this.listeners.get(method) ?? new Set();
    set.add(listener as (params: unknown) => void);
    this.listeners.set(method, set);
    return () => {
      set.delete(listener as (params: unknown) => void);
    };
  }

  /** 等一条协议事件第一次出现 */
  waitEvent<T>(method: string, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`等待 ${method} 事件超时（${timeoutMs}ms）`));
      }, timeoutMs);
      const off = this.on<T>(method, (params) => {
        clearTimeout(timer);
        off();
        resolve(params);
      });
    });
  }
}

/**
 * 像真人一样上传：先拦住浏览器的文件选择框，执行 trigger（通常是点击「上传」按钮），
 * 等页面自己弹出文件选择框后，把文件路径交给它真正使用的那个文件框。
 *
 * 有些组件不认脚本直接给文件框赋值，只处理真实选择文件触发的事件，这时用这个办法。
 */
export async function uploadViaFileChooser(options: {
  cdpHttp: string;
  targetId: string;
  files: string[];
  trigger: () => Promise<void>;
  timeoutMs?: number;
}): Promise<void> {
  const target = (await listTargets(options.cdpHttp)).find((item) => item.id === options.targetId);
  if (!target?.webSocketDebuggerUrl) {
    throw new Error(`找不到调试目标 ${options.targetId}，标签页可能已关闭`);
  }
  const session = await CdpSession.connect(target.webSocketDebuggerUrl);
  try {
    await session.send("Page.enable");
    await session.send("Page.setInterceptFileChooserDialog", { enabled: true });
    const opened = session.waitEvent<{ frameId: string; mode: string; backendNodeId: number }>(
      "Page.fileChooserOpened",
      options.timeoutMs ?? 15_000,
    );
    try {
      await options.trigger();
    } catch (error) {
      // trigger 没有成功时不再等文件选择框事件，否则那个等待会在超时后变成没人处理的拒绝
      opened.catch(() => undefined);
      throw error;
    }
    const chooser = await opened;
    await session.send("DOM.setFileInputFiles", {
      files: options.files.map((file) => path.resolve(file)),
      backendNodeId: chooser.backendNodeId,
    });
  } finally {
    await session.send("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => undefined);
    session.close();
  }
}

/**
 * 把本地文件的路径交给页面上第 index 个匹配 selector 的文件选择框。
 * 返回文件框里最终的文件列表，用于确认 Chrome 确实读到了文件。
 */
export async function setFileInputFiles(options: {
  cdpHttp: string;
  targetId: string;
  selector: string;
  files: string[];
  index?: number;
}): Promise<FileMeta[]> {
  const target = (await listTargets(options.cdpHttp)).find((item) => item.id === options.targetId);
  if (!target?.webSocketDebuggerUrl) {
    throw new Error(`找不到调试目标 ${options.targetId}，标签页可能已关闭`);
  }
  const files = options.files.map((file) => path.resolve(file));
  const session = await CdpSession.connect(target.webSocketDebuggerUrl);
  try {
    const { root } = await session.send<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 0 });
    const { nodeIds } = await session.send<{ nodeIds: number[] }>("DOM.querySelectorAll", {
      nodeId: root.nodeId,
      selector: options.selector,
    });
    if (nodeIds.length === 0) {
      throw new Error(`页面上没有找到 ${options.selector}`);
    }
    const index = options.index ?? 0;
    const nodeId = nodeIds[index];
    if (nodeId === undefined) {
      throw new Error(`页面上只有 ${nodeIds.length} 个 ${options.selector}，取不到第 ${index + 1} 个`);
    }
    await session.send("DOM.setFileInputFiles", { files, nodeId });

    const { object } = await session.send<{ object: { objectId: string } }>("DOM.resolveNode", { nodeId });
    const readBack = await session.send<{ result: { value: FileMeta[] } }>("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration:
        "function () { return Array.prototype.map.call(this.files, function (f) { return { name: f.name, size: f.size, type: f.type }; }); }",
      returnByValue: true,
    });
    return readBack.result.value;
  } finally {
    session.close();
  }
}
