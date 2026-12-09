// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
// ported verbatim from src/components/motion/AnimatedNumber.tsx; only the import specifiers are
// relative (this build has no `@/` alias). No Tauri, pure motion/react.
import { AnimatePresence, motion } from "motion/react";
import { EASE_APPLE } from "../../lib/motion";
import { cn } from "../../lib/cn";

export function AnimatedNumber({
  value,
  className,
}: {
  value: number;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "relative inline-flex items-center justify-center overflow-hidden tabular-nums",
        className
      )}
    >
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={value}
          initial={{ y: 6, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: -6, opacity: 0 }}
          transition={{ duration: 0.16, ease: EASE_APPLE }}
          className="inline-block"
        >
          {value}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}
