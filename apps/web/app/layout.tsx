import type { ReactNode } from "react";
import "./globals.css";

export const metadata = {
  title: "EasyPWS",
  description: "看价格、优惠和历史",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN">
      <body>{children}</body>
    </html>
  );
}
