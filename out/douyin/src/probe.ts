/**
 * 探测小工具：在已打开的任务标签页上按顺序执行几条简单操作，用来逐步确认
 * 页面结构（下拉、弹窗、封面对话框）。每条操作之后都会截图。
 *
 *   npx tsx src/probe.ts dump <名字>
 *   npx tsx src/probe.ts click "请选择合集" dump collection
 *   npx tsx src/probe.ts click "xpath=//button[1]" dump result
 *   npx tsx src/probe.ts upload 'input[type="file"][accept*="image"]' "D:/path/a.png" dump cover
 *   npx tsx src/probe.ts pick 'div[class*="selectArea"] div.semi-upload' "D:/path/a.png"
 *   npx tsx src/probe.ts type "文字"
 *   npx tsx src/probe.ts press Escape
 *   npx tsx src/probe.ts wait 2000
 *   npx tsx src/probe.ts shot <名字>
 *   npx tsx src/probe.ts eval "<表达式>"
 *
 * click 的目标：以 xpath= 或 css= 开头时按选择器处理，否则按文字精确匹配。
 */
import fs from "node:fs";
import path from "node:path";
import type { Locator, Page } from "@browserbasehq/stagehand";
import {
  attachTabWhere,
  attachTaskTab,
  CDP_HTTP,
  connect,
  disconnect,
  dumpPage,
  errorText,
  initRun,
  logModelUsage,
  sleep,
  type PageStructure,
  type Tab,
} from "./core.js";
import { setFileInputFiles, uploadViaFileChooser } from "./upload.js";

const run = initRun("probe");

function locate(page: Page, target: string): Locator {
  if (target.startsWith("xpath=")) return page.locator(target);
  if (target.startsWith("css=")) return page.locator(target.slice(4));
  return page.getByText(target, { exact: true });
}

function printStructure(prefix: string): void {
  const file = path.join(run.dir, `${prefix}-structure.json`);
  const structure = JSON.parse(fs.readFileSync(file, "utf8")) as PageStructure;
  const show = (item: PageStructure["buttons"][number]) =>
    [
      item.tag,
      item.id && `#${item.id}`,
      item.type,
      item.accept && `accept=${item.accept}`,
      item.placeholder && `提示=${item.placeholder}`,
      item.classes && `class=${item.classes.slice(0, 60)}`,
      item.text && `文字=${item.text.slice(0, 40)}`,
      `位置=${item.box.x},${item.box.y} ${item.box.w}x${item.box.h}`,
    ]
      .filter(Boolean)
      .join(" | ");
  const out: string[] = [`地址：${structure.url}`];
  out.push("--- 文件框 ---", ...structure.fileInputs.map((item) => `  ${show(item)}`));
  out.push("--- 可见的文字输入框 ---", ...structure.textInputs.filter((i) => i.visible).map((item) => `  ${show(item)}`));
  out.push("--- 编辑框 ---", ...structure.editors.map((item) => `  ${show(item)}`));
  out.push("--- 可见按钮 ---", ...structure.buttons.map((item) => `  ${show(item)}`));
  out.push("--- 页面文字（末尾 1500 字）---", structure.pageText.slice(-1500));
  fs.writeFileSync(path.join(run.dir, `${prefix}-summary.txt`), `${out.join("\n")}\n`);
  console.log(out.join("\n"));
}

async function main(): Promise<void> {
  run.log(`运行目录：${run.dir}`);
  const session = await connect(run);
  try {
    const argv = process.argv.slice(2);
    // 第一个参数是 tab=<地址前缀> 时，接到地址以它开头的标签页，而不是任务标签页
    let tab: Tab;
    if (argv[0]?.startsWith("tab=")) {
      const prefix = argv[0].slice(4);
      argv.shift();
      tab = await attachTabWhere(session, (url) => url.startsWith(prefix), `地址以 ${prefix} 开头的标签页`);
    } else {
      tab = await attachTaskTab(session);
    }
    const { page, targetId } = tab;
    if (argv.length === 0) throw new Error("没有给操作，见文件开头的用法说明");

    // 第一个参数是 net 时，记录后续操作产生的相关网络请求
    if (argv[0] === "net") {
      argv.shift();
      await page.onResponse((response) => {
        const url = response.url();
        if (/upload|cover|image|media|material|poster|crop/i.test(url) || response.status() >= 400) {
          run.log(`网络 ${response.status()} ${url.slice(0, 140)}`);
        }
      });
    }

    let index = 0;
    // 每条操作占用 1 个命令词，加上它自己的参数个数
    for (let i = 0; i < argv.length; ) {
      const command = argv[i];
      index += 1;
      const name = String(index).padStart(2, "0");
      let arity = 1;
      switch (command) {
        case "dump":
          await dumpPage(session, page, argv[i + 1]);
          printStructure(argv[i + 1]);
          arity = 2;
          break;
        case "click": {
          const target = locate(page, argv[i + 1]).first();
          const count = await target.count();
          run.log(`click ${argv[i + 1]}：匹配到 ${count} 个元素`);
          if (count === 0) throw new Error(`没有找到 ${argv[i + 1]}`);
          await target.click();
          await sleep(1500);
          await run.shot(page, `${name}-click`);
          arity = 2;
          break;
        }
        case "upload": {
          const files = await setFileInputFiles({
            cdpHttp: CDP_HTTP,
            targetId,
            selector: argv[i + 1].replace(/^css=/, ""),
            files: [argv[i + 2]],
          });
          run.log(`upload：${JSON.stringify(files)}`);
          await sleep(2500);
          await run.shot(page, `${name}-upload`);
          arity = 3;
          break;
        }
        case "pick": {
          // 真人式上传：点击按钮 → 拦截文件选择框 → 交文件
          const selector = argv[i + 1].replace(/^css=/, "");
          await uploadViaFileChooser({
            cdpHttp: CDP_HTTP,
            targetId,
            files: [argv[i + 2]],
            trigger: async () => {
              await page.locator(selector).first().click();
            },
          });
          run.log(`pick 完成`);
          await sleep(3000);
          await run.shot(page, `${name}-pick`);
          arity = 3;
          break;
        }
        case "sdupload": {
          // 走 SDK 自己的 setInputFiles（单文件上限 50 MiB）
          await page.locator(argv[i + 1].replace(/^css=/, "")).first().setInputFiles(argv[i + 2]);
          run.log(`sdupload 完成`);
          await sleep(2500);
          await run.shot(page, `${name}-sdupload`);
          arity = 3;
          break;
        }
        case "type":
          await page.type(argv[i + 1]);
          await sleep(800);
          await run.shot(page, `${name}-type`);
          arity = 2;
          break;
        case "press":
          await page.keyPress(argv[i + 1]);
          await sleep(800);
          await run.shot(page, `${name}-press`);
          arity = 2;
          break;
        case "mouse":
          // 按坐标点击：mouse <x> <y>
          await page.click(Number(argv[i + 1]), Number(argv[i + 2]));
          await sleep(1000);
          await run.shot(page, `${name}-mouse`);
          arity = 3;
          break;
        case "wait":
          await sleep(Number(argv[i + 1]));
          arity = 2;
          break;
        case "shot":
          run.log(`截图：${await run.shot(page, argv[i + 1])}`);
          arity = 2;
          break;
        case "eval": {
          const value = await page.evaluate<unknown>(argv[i + 1]);
          run.log(`eval 结果：${JSON.stringify(value)}`);
          arity = 2;
          break;
        }
        default:
          throw new Error(`不认识的操作：${command}`);
      }
      i += arity;
    }
  } finally {
    logModelUsage(session);
    await disconnect(session);
  }
}

main().catch((error: unknown) => {
  console.error(`\n探测失败：${errorText(error)}`);
  console.error(`日志和截图：${run.dir}`);
  process.exitCode = 1;
});
