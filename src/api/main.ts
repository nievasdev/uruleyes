/**
 * Entry point of the API (Dockerfile and `npm run serve`). It refuses to start without the salt of
 * the IP hashes; everything else lives in `arrancar()` (server.ts).
 */
import { requireFeedbackSalt } from "./feedback-salt";
import { arrancar } from "./server";

requireFeedbackSalt(process.env.FEEDBACK_SALT);
void arrancar();
