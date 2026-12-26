"use client";

/**
 * What a conversation row reaches for without being handed it through every level: the picture
 * preview, the folder and conversation it belongs to, the review panel, and the composer a widget
 * writes into. The page provides them; a side branch provides its own conversation id and folder
 * so the rows it draws behave like the conversation's own.
 */

import { createContext } from "react";
import type { ReviewSource, ReviewTarget } from "../api";

/** Where a picture opens: a tool's working screenshot beside the conversation, or a message picture over it. */
export type ImagePreviewMode = "panel" | "lightbox";

/** Opens the picture preview; the lightbox itself is rendered once, by the page. */
export const ImagePreviewContext = createContext<(src: string, alt: string, path?: string, mode?: ImagePreviewMode) => void>(() => {});
/** The open conversation's folder, for a row that has to read a file again (an old image read). */
export const ConversationCwdContext = createContext<string>("");
/** The open conversation's id, for a row that has to ask the service for a stored artifact. */
export const ConversationIdContext = createContext<string>("");

/**
 * Opens the review panel on a source, from anywhere in the thread. A context rather than a
 * callback passed down: the change card is drawn several rows deep inside memoized turns, and the
 * one thing it needs from the page is this.
 */
export const OpenReviewContext = createContext<(source: ReviewSource, focusPath?: string, target?: ReviewTarget) => void>(() => {});
export const OpenFileContext = createContext<(filePath: string) => void>(() => {});
export const WidgetSendContext = createContext<(text: string) => void>(() => {});
