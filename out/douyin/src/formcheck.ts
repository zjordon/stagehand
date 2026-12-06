/**
 * 保存前的表单核对：让模型把表单读出来，和任务要求逐项比对。
 * 精确版（index.ts）和 act 版（act.ts）共用。
 */
import { z } from "zod/v4";
import { TASK } from "./task.js";

export const FormCheck = z.object({
  title: z.string(),
  summary: z.string(),
  collection: z.string(),
  declaration: z.string(),
  consistent: z.boolean(),
  note: z.string(),
});

export const FORM_CHECK_PROMPT =
  `这是抖音创作者中心的作品编辑页。请读出当前表单里：作品标题输入框的内容（title）、` +
  `作品简介编辑框的内容（summary）、已选择的合集名称（collection，即合集下拉框里现在显示的名称）、` +
  `自主声明当前的选择（declaration）。然后判断它们是否与下面的要求一致：` +
  `标题应为「${TASK.title}」，简介应为「${TASK.subtitle}」，合集应为「${TASK.collection}」，` +
  `自主声明应为「${TASK.declaration}」。四项全部一致时 consistent 为 true，否则为 false，` +
  `并在 note 里说明哪一项不一致、实际是什么。`;

export type FormData = z.infer<typeof FormCheck>;
