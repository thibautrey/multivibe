import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../i18n";
import {
  currentFloatingViewport,
  observeFloatingViewportChanges,
  placeFloatingMenu,
  type FloatingMenuAnchor,
  type FloatingMenuPlacement,
} from "../../lib/floatingMenu";
import type { DashboardUser } from "../../types";
import { accountInitials } from "../../lib/ui";

type Props = {
  user: DashboardUser | null;
  role: "admin" | "member" | null;
  onOpenAccount: () => void;
  onOpenNotifications: () => void;
  onOpenSecurity: () => void;
  /** Anonymous sharing is workspace-wide, so only administrators get the page. */
  onOpenPrivacy?: () => void;
  /** Lock the dashboard. Omitted when the session has no local authentication. */
  onLock?: () => void;
  /** Show the repository link, when the host advertises the promotion. */
  showGitHub?: boolean;
  githubUrl?: string;
};

function PersonIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="8.5" r="3.6" />
      <path d="M4.8 20c.6-3.7 3.3-5.6 7.2-5.6s6.6 1.9 7.2 5.6" />
    </svg>
  );
}

function MailIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="m3.5 6.5 8.5 6 8.5-6" />
    </svg>
  );
}

function ShieldIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3 5 6v5c0 4.4 3 8.4 7 10 4-1.6 7-5.6 7-10V6z" />
      <path d="m9 12 2 2 4-4" />
    </svg>
  );
}

function PrivacyIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17" />
      <path d="M12 3.5c2.4 2.4 3.7 5.3 3.7 8.5s-1.3 6.1-3.7 8.5c-2.4-2.4-3.7-5.3-3.7-8.5S9.6 5.9 12 3.5Z" />
    </svg>
  );
}

function LockIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      <rect x="5" y="10" width="14" height="11" rx="2" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" />
    </svg>
  );
}

function GitHubIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 2.8a9.4 9.4 0 0 0-3 18.3c.5.1.6-.2.6-.4v-1.8c-2.7.6-3.3-1.1-3.3-1.1-.4-1.1-1.1-1.4-1.1-1.4-.9-.6.1-.6.1-.6 1 0 1.5 1 1.5 1 .9 1.5 2.3 1.1 2.9.8.1-.6.4-1.1.7-1.3-2.2-.2-4.5-1.1-4.5-4.7 0-1 .4-1.9 1-2.5-.1-.3-.4-1.3.1-2.5 0 0 .8-.3 2.6 1a9 9 0 0 1 4.7 0c1.8-1.2 2.6-1 2.6-1 .5 1.2.2 2.2.1 2.5.6.6 1 1.5 1 2.5 0 3.6-2.3 4.5-4.5 4.7.4.3.7.9.7 1.8v2.6c0 .3.2.6.7.4A9.4 9.4 0 0 0 12 2.8Z" />
    </svg>
  );
}

/**
 * The account control that closes the sidebar. One trigger replaces the stack of
 * passkey, lock and repository buttons, and everything that changes account
 * state lives on the Account page instead. Theme and language live in the
 * sidebar footer, next to the system status.
 */
export function AccountMenu({
  user,
  role,
  onOpenAccount,
  onOpenNotifications,
  onOpenSecurity,
  onOpenPrivacy,
  onLock,
  showGitHub,
  githubUrl,
}: Props) {
  const t = useT();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<FloatingMenuAnchor | null>(null);
  const [placement, setPlacement] = useState<FloatingMenuPlacement | null>(null);

  const displayName = user?.name?.trim() || user?.email || t("Administrator");
  const subtitle = user?.name?.trim() ? user.email : role === "member" ? t("Member") : t("Administrator");
  const close = useCallback((restoreFocus = false) => {
    setAnchor(null);
    setPlacement(null);
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  const open = () => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    // The mobile footer lives at the end of a scrollable dialog: bring the
    // trigger into view before measuring, so the menu is placed on screen.
    trigger.scrollIntoView({ block: "nearest", inline: "nearest" });
    const rect = trigger.getBoundingClientRect();
    const next = { top: rect.top, bottom: rect.bottom, right: rect.right };
    setAnchor(next);
    setPlacement(
      placeFloatingMenu(next, { width: 268, height: 412 }, currentFloatingViewport()),
    );
  };

  /** Keep the popover next to its trigger while any ancestor scrolls. */
  const follow = useCallback((menu: HTMLElement) => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const viewport = currentFloatingViewport();
    const inView = rect.bottom > viewport.top && rect.top < viewport.top + viewport.height;
    if (!inView) {
      close();
      return;
    }
    const nextAnchor = { top: rect.top, bottom: rect.bottom, right: rect.right };
    setAnchor(nextAnchor);
    setPlacement(
      placeFloatingMenu(
        nextAnchor,
        { width: menu.offsetWidth, height: menu.scrollHeight },
        viewport,
      ),
    );
  }, [close]);

  // The first placement uses an estimate; once mounted, the real height decides
  // whether the popover opens above or below the trigger.
  useLayoutEffect(() => {
    const menu = popoverRef.current;
    if (!anchor || !placement || !menu) return;
    const next = placeFloatingMenu(
      anchor,
      { width: menu.offsetWidth, height: menu.scrollHeight },
      currentFloatingViewport(),
    );
    if (
      next.top !== placement.top ||
      next.left !== placement.left ||
      next.side !== placement.side ||
      next.maxHeight !== placement.maxHeight
    ) {
      setPlacement(next);
    }
  }, [anchor, placement]);

  useEffect(() => {
    if (!placement) return;
    const menu = popoverRef.current;
    if (!menu) return;
    const focusTarget = menu.querySelector<HTMLElement>("button, a");
    focusTarget?.focus();

    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return close();
      if (target.closest(".sidebar-account-popover") || target.closest(".sidebar-account-trigger")) return;
      close();
    };
    // A scroll outside the popover moves the trigger with the page, so the menu
    // follows it instead of closing; a resize re-places against the new viewport.
    let frame = 0;
    const onScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof Element && target.closest(".sidebar-account-popover")) return;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        follow(menu);
      });
    };
    const onResize = () => follow(menu);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close(true);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    document.addEventListener("keydown", onKeyDown);
    const stopObserving = observeFloatingViewportChanges(window.visualViewport, onResize);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("keydown", onKeyDown);
      stopObserving();
    };
  }, [close, follow, placement]);

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      className="sidebar-account-trigger"
      aria-haspopup="dialog"
      aria-expanded={placement !== null}
      onClick={() => (placement ? close() : open())}
    >
      <span className="sidebar-account-avatar" aria-hidden="true">{accountInitials(user?.name, user?.email)}</span>
      <span className="sidebar-account-copy">
        <strong>{displayName}</strong>
        <small>{subtitle}</small>
      </span>
      <svg className="sidebar-account-chevron" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d={placement ? "m6 15 6-6 6 6" : "m6 9 6 6 6-6"} />
      </svg>
    </button>
  );

  return (
    <div className="sidebar-account">
      {trigger}
      {placement &&
        createPortal(
          <div
            ref={popoverRef}
            className="sidebar-account-popover"
            role="dialog"
            aria-label={t("Account menu")}
            data-placement={placement.side}
            style={{
              top: placement.top,
              left: placement.left,
              maxHeight: placement.maxHeight,
              maxWidth: placement.maxWidth,
            }}
          >
            <div className="sidebar-account-identity">
              <span className="sidebar-account-avatar" aria-hidden="true">{accountInitials(user?.name, user?.email)}</span>
              <span className="sidebar-account-identity-copy">
                <span className="sidebar-account-identity-name">
                  <strong>{displayName}</strong>
                  <span className="badge">{role === "member" ? t("Member") : t("Administrator")}</span>
                </span>
                {user?.email && user.email !== displayName && <small>{user.email}</small>}
              </span>
            </div>

            <button
              type="button"
              className="sidebar-account-item"
              onClick={() => {
                close();
                onOpenAccount();
              }}
            >
              <PersonIcon />
              <span>{t("Account")}</span>
            </button>

            <button
              type="button"
              className="sidebar-account-item"
              onClick={() => {
                close();
                onOpenNotifications();
              }}
            >
              <MailIcon />
              <span>{t("Notifications")}</span>
            </button>

            <button
              type="button"
              className="sidebar-account-item"
              onClick={() => {
                close();
                onOpenSecurity();
              }}
            >
              <ShieldIcon />
              <span>{t("Security")}</span>
            </button>

            {onOpenPrivacy && (
              <button
                type="button"
                className="sidebar-account-item"
                onClick={() => {
                  close();
                  onOpenPrivacy();
                }}
              >
                <PrivacyIcon />
                <span>{t("Privacy")}</span>
              </button>
            )}

            {(onLock || (showGitHub && githubUrl)) && (
              <div className="sidebar-account-links">
                {onLock && (
                  <button type="button" className="sidebar-account-item" onClick={() => { close(); onLock(); }}>
                    <LockIcon />
                    <span>{t("Logout")}</span>
                  </button>
                )}
                {showGitHub && githubUrl && (
                  <a className="sidebar-account-item" href={githubUrl} target="_blank" rel="noreferrer" onClick={() => close()}>
                    <GitHubIcon />
                    <span>{t("View on GitHub")}</span>
                  </a>
                )}
              </div>
            )}
          </div>,
          // A portaled popover would fall behind the mobile navigation, which is
          // a modal dialog in the browser's top layer: keep the menu inside it.
          triggerRef.current?.closest("dialog") ?? document.body,
        )}
    </div>
  );
}
