/**
 * Surfaces reserved for members.
 *
 * Prepaid credit belongs to the person who buys it: a member tops up a wallet
 * that the instance draws from, and the Credit tab is where they do it. The
 * operator does not have a wallet to top up, funds providers directly and
 * grants member credit from the admin panel, so a Credit tab would only show an
 * empty balance and a checkout that cannot apply to them.
 */
const MEMBER_ONLY_TABS: ReadonlyArray<string> = ["billing"];

/** Whether a dashboard tab applies to the role of the current session. */
export function tabVisibleForRole(tabId: string, isMember: boolean): boolean {
  return isMember || !MEMBER_ONLY_TABS.includes(tabId);
}
