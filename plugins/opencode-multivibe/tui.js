import { Plugin } from "@opencode/plugin/tui";
import { loadClientConfig, startNotificationStream } from "./client.js";

const TOAST_VARIANT = {
  info: "info",
  success: "success",
  warning: "warning",
  error: "error",
};

/**
 * MultiVibe notifications in the terminal UI.
 *
 * OpenCode has no provider-push channel: a chat completion cannot carry an
 * out-of-band message without polluting the conversation. This plugin reads the
 * provider's own notification stream with the key the well-known connection
 * already stored, so quota and billing warnings arrive without touching the
 * model context.
 */
export default Plugin.define({
  id: "multivibe.notifications",
  setup(context) {
    const config = loadClientConfig({ options: context.options });
    if (!config) return () => {};

    return startNotificationStream({
      baseUrl: config.baseUrl,
      apiKey: config.apiKey,
      onNotification(notification) {
        const variant = TOAST_VARIANT[notification.severity] ?? "info";
        context.ui.toast.show({
          title: notification.title,
          message: notification.message,
          variant,
        });
        // A warning matters when the member is looking elsewhere; `info` stays
        // in the corner so it never steals focus.
        if (notification.severity === "warning" || notification.severity === "error") {
          void context.attention.notify({
            title: notification.title,
            message: notification.message,
            notification: { when: "blurred" },
            sound: { name: "error", when: "blurred" },
          });
        }
      },
    });
  },
});
