/**
 * GLM 回调自测：不依赖浏览器，直接用 Stagehand 的请求格式调用一次回调。
 *   npm run selftest
 */
import "./env.js";
import { createGlmGenerate } from "./glm.js";

const apiKey = process.env.ZHIPU_API_KEY;
if (!apiKey) {
  console.error("没有找到 ZHIPU_API_KEY");
  process.exit(1);
}

const schema = {
  type: "object",
  properties: {
    apples: { type: "number", description: "盒子里苹果的数量" },
    sky: { type: "string", description: "天空的颜色" },
  },
  required: ["apples", "sky"],
  additionalProperties: false,
};

const { generate, stats } = createGlmGenerate({ apiKey, log: (line) => console.log(line) });

const result = await generate({
  messages: [
    {
      role: "user",
      content: [
        {
          type: "text",
          text: "阅读这段话并按要求输出：天空的颜色是蓝色，盒子里有 3 个苹果。",
        },
      ],
    },
  ],
  systemPrompt: "你是信息抽取助手，只根据给定文字回答。",
  temperature: 0,
  responseFormat: { type: "json_schema", name: "extraction", schema },
});

console.log("返回：", JSON.stringify(result, null, 2));
console.log("统计：", JSON.stringify(stats));

const structured = result.outputFormat === "json_schema" ? result.structuredContent : undefined;
const data = structured as { apples?: number; sky?: string } | undefined;
if (data?.apples === 3 && data.sky?.includes("蓝")) {
  console.log("GLM 回调自测通过");
} else {
  console.error("GLM 回调自测失败：结果不符合预期");
  process.exit(1);
}
