/**
 * 查看草稿是否还在（只查看，不点「继续编辑」）。
 *
 * 创作者中心的草稿不在「内容管理」里：存草稿后回到发布视频页，顶部会出现
 * 「你还有上次未发布的视频，是否继续编辑？」的提示条。看到它就说明草稿还在。
 *
 *   npm run drafts
 */
import {
  assertLoggedIn,
  connect,
  disconnect,
  initRun,
  logModelUsage,
  openTab,
  pageText,
  SELECTORS,
  sleep,
  TASK,
  waitFor,
} from "./core.js";

const run = initRun("drafts");
const DRAFT_BANNER = /上次未发布的视频/;

async function main(): Promise<void> {
  run.log(`运行目录：${run.dir}`);
  const session = await connect(run);
  try {
    const { page } = await openTab(session, TASK.uploadPageUrl);
    if (!(await waitFor(page, SELECTORS.videoInput, 60_000))) {
      throw new Error("发布视频页面没有加载出来");
    }
    await sleep(2_000);
    const text = await pageText(page);
    assertLoggedIn(page, text);
    await run.shot(page, "upload-page");
    const hasDraft = DRAFT_BANNER.test(text);
    run.log(hasDraft ? "发布视频页上有「上次未发布的视频」提示：草稿在" : "发布视频页上没有草稿提示：当前没有存着草稿");
    // 看完就关掉这个标签页，不动原来的页面，也不点「继续编辑」
    await page.close();
  } finally {
    logModelUsage(session);
    await disconnect(session);
  }
}

main().catch((error: unknown) => {
  console.error(`\n查看失败：${error instanceof Error ? error.message : String(error)}`);
  console.error(`日志和截图：${run.dir}`);
  process.exitCode = 1;
});
