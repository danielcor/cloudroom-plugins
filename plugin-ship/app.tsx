import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { PUBLISH_CONFIRM_RENDERER_ID } from "./src/ui/publish-confirm-model.js";
import { PublishConfirmCard } from "./src/ui/PublishConfirmCard.js";
import "./app.css";

export default definePluginApp((app) => {
  app.slots.pendingInteraction({
    id: PUBLISH_CONFIRM_RENDERER_ID,
    component: PublishConfirmCard,
  });
});
