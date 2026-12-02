// The names the browser spec looks for in the chat box's `/` and `@` menus. It lives on its own
// so the spec can read them without pulling the service in behind them: `console/e2e` is
// type-checked with the console's own (es2023) settings.
export const COMPOSER_FIXTURE = {
  globalSkill: '发布前自检',
  projectSkill: '控制台视觉回归',
  globalKnowledge: '发布窗口约定',
  projectKnowledge: '试跑接口约定',
  docFile: 'design-spec.md',
  imageFile: 'cover.png',
  pool: '弹性池 kr',
} as const;
