import { MotionConfig } from "framer-motion";
import { AtlasFeedbackProvider } from "./AtlasFeedback.jsx";
import App from "./App.jsx";
import "./modal-scroll-lock.css";

export default function WorkspaceEntry({ initialSession }) {
  return (
    <MotionConfig reducedMotion="user">
      <AtlasFeedbackProvider>
        <App initialSession={initialSession} />
      </AtlasFeedbackProvider>
    </MotionConfig>
  );
}
