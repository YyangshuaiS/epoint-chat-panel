#!/usr/bin/env node
/** 查看 EpointMsg 客户端的发送补丁状态。 */
process.argv.splice(2, 0, 'status');
await import('./index.js');
