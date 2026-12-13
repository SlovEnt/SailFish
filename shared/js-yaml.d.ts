/**
 * js-yaml 的最小类型声明：仓库未引入 @types/js-yaml，而巡检包地基只需要
 * load 一个入口。只声明实际用到的面，避免为一个函数拉全量类型包。
 */
declare module 'js-yaml' {
  /** 解析 YAML 文本为 JS 值；语法错误抛异常（由调用方转结构化问题）。 */
  export function load(input: string): unknown
  /** 把 JS 值序列化为 YAML 文本（导出包清单用）。 */
  export function dump(input: unknown): string
}
