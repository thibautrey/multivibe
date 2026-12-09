/**
 * Provider setup finishes in more than one window.
 *
 * A device-code sign-in is polled from the dashboard, a pasted callback URL is
 * completed from the same dialog, but a browser sign-in is usually finished in
 * another tab that this window cannot observe. In every case the new provider
 * account showing up in the account list is the signal that setup is over, so
 * the dialog that started it can close instead of waiting for a window that
 * will never report the result.
 */
export type SetupAccount = { id: string; provider?: string };

/**
 * Returns the id of an account that appeared after `knownAccountIds` was
 * captured and that belongs to the provider being set up.
 *
 * OpenAI opened the account model, so a record without a provider is an
 * OpenAI account on the server as well.
 */
export function completedSetupAccountId(
  accounts: readonly SetupAccount[],
  knownAccountIds: ReadonlySet<string>,
  provider: string,
): string | undefined {
  return accounts.find(
    (account) =>
      !knownAccountIds.has(account.id) &&
      (account.provider ?? "openai") === provider,
  )?.id;
}

/**
 * True when a completion result still belongs to the dialog on screen.
 *
 * A poll can land after the user cancelled the flow and started another
 * sign-in; that late result must not close the newer dialog. No active flow
 * means the watcher already closed it, so closing again is harmless.
 */
export function isActiveSetupFlow(
  activeFlowId: string | null | undefined,
  flowId: string,
): boolean {
  return activeFlowId == null || activeFlowId === flowId;
}
