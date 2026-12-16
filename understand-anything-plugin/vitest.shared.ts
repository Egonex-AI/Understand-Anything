// 所有测试入口统一使用相同的用例与生命周期超时。
export const testTimeouts = {
  testTimeout: 30_000,
  hookTimeout: 30_000,
} as const;
