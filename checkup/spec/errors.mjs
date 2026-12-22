// 规范解析/比对模块错误码入口：统一 re-export 自 checkup/errors.mjs，不新增任何码。
export * from '../errors.mjs';
export { default } from '../errors.mjs';
