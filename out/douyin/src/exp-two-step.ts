/**
 * 复现 Stagehand 的一个问题：act 处理「下拉框」的第二步为什么被丢掉。
 *
 * act 的两步流程是「点击展开 → 立刻重新抓取页面结构 → 让模型选选项」。这里的合集列表是点击后
 * 才渲染出来的：抓取时页面结构里已经有选项，但同一时刻生成的「节点 → 路径」对照表里还没有，
 * 模型选中的选项找不到位置，第二步被悄悄丢掉，act 仍然报告成功。
 *
 * 做法：点击合集下拉框后立刻连续抓几次页面结构，统计「结构里有、对照表里没有」的选项有几行。
 * 2026-12-06 的结果：点击后约 250 毫秒时 8 行全部缺失，650 毫秒以后补齐。
 *
 * 需要作品编辑页的标签页开着：
 *   npx tsx src/exp-two-step.ts
 */
import { attachTaskTab, connect, disconnect, initRun, sleep } from "./core.js";

const run = initRun("exp-twostep");
const session = await connect(run);
try {
  const { page } = await attachTaskTab(session);
  // 先把已经展开的下拉收起来
  await page.keyPress("Escape");
  await sleep(800);
  const trigger = page.getByText("请选择合集", { exact: true }).first();
  run.log(`「请选择合集」数量：${await trigger.count()}`);

  let t0 = Date.now();
  const snapshots: Array<{ t: number; options: number; missing: string[] }> = [];
  for (let round = 0; round < 3; round += 1) {
    await trigger.click();
    t0 = Date.now();
    for (let i = 0; i < 4; i += 1) {
      const snap = await page.snapshot();
      const options = snap.formattedTree.split("\n").filter((line) => /\] option: /.test(line));
      const missing = options.filter((line) => {
        const id = /\[(\d+-\d+)\]/.exec(line)?.[1];
        return id === undefined || !(id in snap.xpathMap);
      });
      snapshots.push({
        t: Date.now() - t0,
        options: options.length,
        missing: missing.map((line) => line.trim().slice(0, 44)),
      });
      await sleep(250);
    }
    await page.keyPress("Escape");
    await sleep(800);
  }
  for (const item of snapshots) {
    run.log(
      `点击后 ${String(item.t).padStart(5)} ms：结构里选项 ${item.options} 行，路径表里缺 ${item.missing.length} 行` +
        (item.missing.length ? ` → ${item.missing.join(" | ")}` : ""),
    );
  }
} finally {
  await disconnect(session);
}
