/**
 * 读取 out/douyin/.env（没有这个文件就直接用环境变量）。
 * 各个入口都先引入这个文件，再从 process.env 里取配置。
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

/** out/douyin 目录 */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

try {
  // .env 里的值不会覆盖已有的环境变量
  process.loadEnvFile(path.join(ROOT, ".env"));
} catch {
  // 没有 .env 时直接使用环境变量
}
