// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
// ported verbatim from src/components/ModalDialog.tsx (Radix Dialog + motion/react backdrop and
// panel); the upstream required `label` + both className props became a required `title` plus
// optional `backdropClassName` / `panelClassName` / `description` so callers can omit styling,
// and every import is relative (this build has no `@/` alias).
import { useRef, type ReactNode } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { motion } from "motion/react";
import { cn } from "../lib/cn";
import { SPRING_GENTLE, TRANSITION_FAST } from "../lib/motion";

export interface ModalDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Accessible name; rendered as a visually hidden Dialog.Title like upstream's `label`. */
  title: ReactNode;
  children: ReactNode;
  /** Optional accessible description; omitted from the DOM when not provided. */
  description?: ReactNode;
  /** Overlay classes. Defaults to a dim scrim, matching the taste of upstream call sites. */
  backdropClassName?: string;
  /** Panel classes. Defaults to nothing: the caller owns the panel chrome. */
  panelClassName?: string;
}

const DEFAULT_BACKDROP = "z-[220] bg-black/32";

export function ModalDialog({
  open,
  onOpenChange,
  title,
  children,
  description,
  backdropClassName = DEFAULT_BACKDROP,
  panelClassName,
}: ModalDialogProps) {
  const opener = useRef<HTMLElement | null>(null);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay asChild>
          <motion.div
            data-ignore-keyboard
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={TRANSITION_FAST}
            className={cn(
              "fixed inset-0 flex items-center justify-center backdrop-blur-xs p-4",
              backdropClassName
            )}
          >
            <Dialog.Content
              asChild
              aria-modal="true"
              aria-describedby={undefined}
              onOpenAutoFocus={() => {
                const active = document.activeElement;
                opener.current = active instanceof HTMLElement ? active : null;
              }}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                const trigger = opener.current;
                if (trigger?.isConnected) trigger.focus({ preventScroll: true });
              }}
            >
              <motion.div
                initial={{ opacity: 0, scale: 0.96, y: 8 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                transition={SPRING_GENTLE}
                className={panelClassName}
              >
                <Dialog.Title className="sr-only">{title}</Dialog.Title>
                {description !== undefined && (
                  <Dialog.Description className="sr-only">{description}</Dialog.Description>
                )}
                {children}
              </motion.div>
            </Dialog.Content>
          </motion.div>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
