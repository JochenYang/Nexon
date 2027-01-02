"use client";

/**
 * Brand marks for the connector catalog. The collaboration icons are the services' own SVG marks
 * bundled with the renderer; mail connectors use their official site icons. Everything is local,
 * so the connectors page works offline and in every theme.
 */

import notion from "@/assets/connector-icons/notion.svg";
import linear from "@/assets/connector-icons/linear.svg";
import tencentDocs from "@/assets/connector-icons/tencent-docs.svg";
import feishuRaw from "@/assets/connector-icons/feishu.svg?raw";
import wecom from "@/assets/connector-icons/wecom.svg";
import dingtalk from "@/assets/connector-icons/dingtalk.svg";
import tencentMeeting from "@/assets/connector-icons/tencent-meeting.svg";
import atlassian from "@/assets/connector-icons/atlassian.svg";
import airtable from "@/assets/connector-icons/airtable.svg";
import qqMail from "@/assets/connector-icons/qq-mail.ico";
import foxmail from "@/assets/connector-icons/foxmail.ico";
import mail163 from "@/assets/connector-icons/mail-163.png";
import gmailRaw from "@/assets/connector-icons/gmail.svg?raw";
import outlookRaw from "@/assets/connector-icons/outlook.svg?raw";

const MARKS: Record<string, { src?: string; raw?: string; contain?: boolean }> = {
  notion: { src: notion },
  linear: { src: linear },
  "tencent-docs": { src: tencentDocs },
  feishu: { raw: feishuRaw },
  wecom: { src: wecom },
  dingtalk: { src: dingtalk },
  "tencent-meeting": { src: tencentMeeting },
  atlassian: { src: atlassian },
  airtable: { src: airtable },
  "qq-mail": { src: qqMail, contain: true },
  foxmail: { src: foxmail, contain: true },
  "mail-163": { src: mail163, contain: true },
  gmail: { raw: gmailRaw },
  outlook: { raw: outlookRaw },
};

/** One connector's mark; unknown ids (custom connectors) fall back to the first letter tile. */
export function ConnectorIcon({ id, label }: { id: string; label: string }) {
  const mark = MARKS[id];
  if (!mark) {
    return (
      <span
        className="flex size-[42px] shrink-0 items-center justify-center rounded-[10px] bg-secondary"
        aria-hidden="true"
      >
        <span className="text-[15px] font-semibold text-muted-foreground">{Array.from(label.trim())[0] ?? "?"}</span>
      </span>
    );
  }
  return (
    <span
      className="flex size-[42px] shrink-0 items-center justify-center overflow-hidden rounded-[10px] border border-border bg-card"
      aria-hidden="true"
    >
      {mark.raw ? (
        <span
          className="size-[34px] [&>svg]:size-full"
          // The bundled brand SVG is inlined markup (the asset file would be served as a generic
          // MIME type the page refuses inside an <img>).
          dangerouslySetInnerHTML={{ __html: mark.raw }}
        />
      ) : (
        <img
          src={mark.src}
          alt=""
          aria-hidden="true"
          className={mark.contain ? "size-[30px] object-contain" : "size-[34px] object-contain"}
        />
      )}
    </span>
  );
}
