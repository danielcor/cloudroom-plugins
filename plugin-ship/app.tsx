import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { PUBLISH_CONFIRM_RENDERER_ID } from "./src/ui/publish-confirm-model.js";
import { PublishConfirmCard } from "./src/ui/PublishConfirmCard.js";
import { ShipDashboard } from "./src/ui/ShipDashboard.js";
import "./app.css";

export default definePluginApp((app) => {
  app.slots.navPanel({
    id: "ship",
    title: "Ship",
    icon: "git-pull-request",
    path: "ship",
    component: ShipDashboard,
  });
  app.slots.pendingInteraction({
    id: PUBLISH_CONFIRM_RENDERER_ID,
    component: PublishConfirmCard,
  });
});
