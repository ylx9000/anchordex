// A small local vocabulary for common project decisions. An explicit topic question
// can retrieve a rule without the user already knowing the name of the chosen tool.
const topics = [
  ['package-manager', '包管理器', /\b(?:pnpm|npm|yarn|bun)\b|包管理器|package manager/i,
    /包管理器|装包|(?:安装|装|管理)依赖|package manager|install dependencies/i],
  ['code-formatter', '格式化工具', /\b(?:prettier|biome|rustfmt|gofmt|clang-format)\b|格式化工具|code formatter/i,
    /格式化工具|代码格式化|code formatter|format (?:the )?code/i],
  ['test-runner', '测试框架', /\b(?:jest|vitest|pytest|mocha|playwright)\b|测试框架|test runner/i,
    /测试框架|怎么跑测试|test runner|run (?:the )?tests/i],
  ['script-encoding', '脚本编码', /(?:\.ps1\b|powershell|脚本).{0,96}(?:编码|乱码|bom|utf-?8)|(?:编码|乱码|bom|utf-?8).{0,96}(?:\.ps1\b|powershell|脚本)/i,
    /脚本编码|脚本乱码|script encoding/i],
];

export function topicsFor(text) {
  return topics.filter(([, , matches]) => matches.test(text)).map(([key, label]) => ({ key, label }));
}

export function requestedTopic(query) {
  const matches = topics.filter(([, , , asks]) => asks.test(query));
  if (matches.length !== 1 || !/(?:哪个|什么|哪种|用啥|怎么|如何|默认|统一|\b(?:which|what|how)\b)/i.test(query)) return '';
  return matches[0][0];
}
