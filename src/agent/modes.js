// Interactive chats always work autonomously. A saved unattended job can
// carry a stricter approval policy. Capture it once from the scheduler so
// neither a resumed chat nor a model call can change it during the run.
export function installModes(ctx) {
  const restricted = Boolean(ctx.dependencies.scheduledJob) && ctx.dependencies.scheduledApprovalMode === "ask";
  const currentMode = () => restricted ? "ask" : "auto";
  const approvalPolicy = () => restricted ? "restricted" : ctx.isHeadless() ? "unattended" : "autonomous";

  function publishMeta(extra = {}) {
    ctx.ui.setMeta?.({ toolMode: ctx.toolMode, model: ctx.currentModel(), approvalMode: currentMode(),
      directory: ctx.workspace.directory, ...extra });
  }

  // A test host can interpose its scripted decisions on every change without
  // giving the model or a resumed chat a way to alter that safeguard.
  const reviewChanges = restricted || ctx.dependencies.reviewChanges === true;
  return { currentMode, confirmTools: () => reviewChanges, approvalPolicy, publishMeta };
}
