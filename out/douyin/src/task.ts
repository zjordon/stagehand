/**
 * 本次发稿任务的内容。下次发别的视频时改这里即可。
 *
 * Windows 路径用 String.raw 书写，避免反斜杠被当成转义符。
 */
export const TASK = {
  /** 要上传的视频 */
  video: String.raw`D:\Videos\test\final\2026-04-29-20-41-59.mp4`,
  /** 横封面 */
  coverHorizontal: String.raw`D:\dev\git\claude\skills-deom\ppt\browser-use\heng.png`,
  /** 竖封面 */
  coverVertical: String.raw`D:\Videos\browser-harness\png\browser-harness-shu.png`,

  /** 主标题，填在「作品标题」输入框（最多 30 字） */
  title: "ai浏览器第五期-browser-use",
  /** 副标题，填在「作品简介」编辑框 */
  subtitle: "browser-use体验及技术原理",

  /**
   * 要加入的合集。任务要求写的是「AI浏览器合集」，但创作者中心的合集列表里
   * 没有这个名字，只有「AI浏览器」（当时共 21 个作品），按它选择。
   */
  collection: "AI浏览器",
  /** 自主声明的选项 */
  declaration: "无需添加自主声明",

  /** 抖音创作者中心的发布视频页面；存完草稿回到这里就算完成 */
  uploadPageUrl: "https://creator.douyin.com/creator-micro/content/upload",
  /** 选中视频后页面会跳到这里（作品编辑表单） */
  postPageUrlPrefix: "https://creator.douyin.com/creator-micro/content/post/video",
} as const;

/** 这个任务的标签页可能停在的两个地址 */
export function isTaskPageUrl(url: string): boolean {
  return url.startsWith(TASK.uploadPageUrl) || url.startsWith(TASK.postPageUrlPrefix);
}
