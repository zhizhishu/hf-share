// Modified from WaftMail (Apache-2.0, 4d276588a055c15fb44a256f1a5af974dc8d05ea); changes:
// ported verbatim from src/lib/cn.ts (read-only). ClawEmail's shell leans on semantic
// class names, so cn() is only used to merge caller-supplied className overrides.
import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
