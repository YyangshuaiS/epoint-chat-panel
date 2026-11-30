#!/usr/bin/env node
/** 从最近一次备份回滚 app.asar（需先退出客户端）。--list 只看备份。 */
process.argv.splice(2, 0, 'revert');
await import('./index.js');
