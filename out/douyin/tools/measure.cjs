/**
 * 统计代码量和复杂度，用来比较精确定位版（src/index.ts）和 act 版（src/act.ts）：
 *
 *   npm run measure
 *
 * 口径：
 * - 代码行：去掉空行和注释之后的行数
 * - 分支点：同 ESLint 的 complexity 规则。if、各种循环、catch、三目、&&、||、??、case 各算 1，
 *   每个函数基线 1，全部相加就是整个文件的分支点
 */
const ts = require("typescript");
const fs = require("fs");
const path = require("path");

function load(file) {
  const text = fs.readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  // 把注释抹成空白（保留换行），之后非空行就是代码行
  const comments = [];
  const collect = (node) => {
    for (const r of ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []) comments.push(r);
    node.forEachChild(collect);
  };
  collect(sf);
  const chars = text.split("");
  for (const r of comments) {
    for (let i = r.pos; i < r.end; i += 1) if (chars[i] !== "\n") chars[i] = " ";
  }
  const code = chars.join("").split(/\r?\n/);
  return {
    text,
    sf,
    line: (pos) => sf.getLineAndCharacterOfPosition(pos).line,
    isCode: (i) => i < code.length && code[i].trim().length > 0,
    codeLinesIn: (startLine, endLine) => {
      let n = 0;
      for (let i = startLine; i <= endLine; i += 1) if (i < code.length && code[i].trim()) n += 1;
      return n;
    },
    totalLines: code.length - (code[code.length - 1] === "" ? 1 : 0),
  };
}

function isFunction(n) {
  return (
    ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) ||
    ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n)
  );
}

function bump(n) {
  if (
    ts.isIfStatement(n) || ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n) ||
    ts.isWhileStatement(n) || ts.isDoStatement(n) || ts.isCatchClause(n) || ts.isConditionalExpression(n) ||
    ts.isCaseClause(n)
  ) return 1;
  if (
    ts.isBinaryExpression(n) &&
    [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(
      n.operatorToken.kind,
    )
  ) return 1;
  return 0;
}

/**
 * 一段语法树范围内的分支点。baseline 是这段代码自身作用域的基线（函数为 1），
 * topMax 用来找出单个函数的最高值。
 */
function complexityOf(root, baseline = 1) {
  let total = baseline;
  let functions = 0;
  let max = 0;
  const walk = (n) => {
    if (isFunction(n) && n !== root) {
      functions += 1;
      let own = 1;
      const ownWalk = (m) => {
        if (isFunction(m) && m !== n) return;
        own += bump(m);
        m.forEachChild(ownWalk);
      };
      n.forEachChild(ownWalk);
      max = Math.max(max, own);
    }
    total += bump(n);
    n.forEachChild(walk);
  };
  root.forEachChild(walk);
  return { total: total + functions, functions, max };
}

function statementName(stmt) {
  if (stmt.name && stmt.name.getText) return stmt.name.getText();
  if (ts.isVariableStatement(stmt)) return stmt.declarationList.declarations[0].name.getText();
  return ts.SyntaxKind[stmt.kind];
}

const pad = (n, width) => String(n).padStart(width);

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("用法：node tools/measure.cjs <文件...>");
  process.exit(1);
}

for (const file of files) {
  const { text, sf, line, isCode, codeLinesIn, totalLines } = load(file);
  let codeTotal = 0;
  for (let i = 0; i < totalLines; i += 1) if (isCode(i)) codeTotal += 1;
  const fileCx = complexityOf(sf);

  // steps 数组：七个步骤的定义
  const stepsStmt = sf.statements.find((s) => ts.isVariableStatement(s) && statementName(s) === "steps");
  const stepRows = [];
  if (stepsStmt) {
    const init = stepsStmt.declarationList.declarations[0].initializer;
    const arr = ts.isArrayLiteralExpression(init) ? init : init.expression;
    if (arr && ts.isArrayLiteralExpression(arr)) {
      for (const el of arr.elements) {
        const get = (key) =>
          el.properties.find((p) => p.name && p.name.getText() === key)?.initializer?.getText();
        const start = line(el.getStart(sf));
        const end = line(el.getEnd());
        stepRows.push({
          n: get("n"),
          name: get("name")?.replace(/^"|"$/g, ""),
          code: codeLinesIn(start, end),
          cx: complexityOf(el, 0).total,
        });
      }
    }
  }
  const stepsStmtCx = stepsStmt ? complexityOf(stepsStmt).total : 0;
  const stepsCode = stepRows.reduce((s, r) => s + r.code, 0);

  // 七个步骤里带自然语言指令的调用本身占多少行（act 版）。
  // observeThenAct 的最后一个参数是核对函数，不计入调用本身，单独统计。
  const INSTRUCTION_CALLS = new Set(["aiAct", "aiObserve", "aiExtract", "observeThenAct"]);
  let instructionCalls = 0;
  let instructionLines = 0;
  let validatorLines = 0;
  if (stepsStmt) {
    const callLines = new Set();
    const checkLines = new Set();
    const addSpan = (set, start, end) => {
      for (let i = start; i <= end; i += 1) if (isCode(i)) set.add(i);
    };
    const visit = (n) => {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && INSTRUCTION_CALLS.has(n.expression.text)) {
        const hasCheck = n.expression.text === "observeThenAct" && n.arguments.length >= 4;
        instructionCalls += 1;
        addSpan(callLines, line(n.getStart(sf)), line(hasCheck ? n.arguments[2].getEnd() : n.getEnd()));
        if (hasCheck) addSpan(checkLines, line(n.arguments[3].getStart(sf)), line(n.arguments[3].getEnd()));
      }
      n.forEachChild(visit);
    };
    visit(stepsStmt);
    instructionLines = callLines.size;
    validatorLines = checkLines.size;
  }

  const selectors = new Set(text.match(/SELECTORS\.[A-Za-z]+/g) ?? []);
  const getByText = (text.match(/getByText\(/g) ?? []).length;

  console.log(`${path.basename(file)}：总行数 ${totalLines}，代码行 ${codeTotal}，分支点 ${fileCx.total}，最复杂的函数 ${fileCx.max}`);
  console.log(`  依赖页面结构的表达式：SELECTORS 常量 ${selectors.size} 个，getByText 文字定位 ${getByText} 处`);
  if (stepsStmt) {
    console.log(`  七个步骤：代码行 ${stepsCode}，分支点 ${stepsStmtCx}`);
    console.log(`  步骤之外：代码行 ${codeTotal - stepsCode}，分支点 ${fileCx.total - stepsStmtCx}`);
  }
  if (instructionCalls > 0) {
    console.log(
      `  七个步骤里的自然语言调用：${instructionCalls} 次，调用本身 ${instructionLines} 代码行，核对函数另有 ${validatorLines} 行`,
    );
  }
  console.log("  每一步：");
  for (const r of stepRows) console.log(`    #${r.n} ${r.name}  代码行 ${pad(r.code, 3)}  分支点 ${pad(r.cx, 3)}`);
  console.log("  按顶层代码块：");
  let lastKind = "";
  for (const stmt of sf.statements) {
    const start = line(stmt.getStart(sf));
    const end = line(stmt.getEnd());
    const kind = ts.SyntaxKind[stmt.kind];
    const name = statementName(stmt);
    // 连续的 import 合并成一行
    if (kind === "ImportDeclaration") {
      if (lastKind === "ImportDeclaration") continue;
    }
    lastKind = kind;
    const c = complexityOf(stmt);
    console.log(
      `    ${pad(start + 1, 4)}-${String(end + 1).padEnd(4)}  代码行 ${pad(codeLinesIn(start, end), 3)}  分支点 ${pad(c.total, 3)}  ${name}`,
    );
  }
  console.log("");
}
