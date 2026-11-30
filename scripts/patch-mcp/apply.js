#!/usr/bin/env node
/** 打发送补丁（会先备份；需先退出客户端，或加 --force 自动结束进程）。 */
process.argv.splice(2, 0, 'apply');
await import('./index.js');
