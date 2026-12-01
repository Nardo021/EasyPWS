"use client";

import { useEffect, useRef } from "react";
import * as echarts from "echarts";
import type { PricePoint } from "../lib/api";

function recordedAt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso.slice(0, 16).replace("T", " ");
  }
  const parts = new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Sydney",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  const nowYear = new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Sydney",
    year: "numeric",
  }).format(new Date());
  const month = String(Number(pick("month")));
  const day = String(Number(pick("day")));
  const dateText = pick("year") === nowYear
    ? `${month}月${day}日`
    : `${pick("year")}年${month}月${day}日`;
  return `${dateText} ${pick("hour").padStart(2, "0")}:${pick("minute").padStart(2, "0")}`;
}

export function PriceChart({ points }: { points: PricePoint[] }) {
  const ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!ref.current || points.length === 0) {
      return;
    }
    const chart = echarts.init(ref.current);
    const narrow = () => (ref.current?.clientWidth ?? 0) < 360;
    chart.setOption({
      backgroundColor: "transparent",
      grid: { left: 40, right: 16, top: 24, bottom: 36 },
      tooltip: { trigger: "axis" },
      xAxis: {
        type: "category",
        data: points.map((p) => recordedAt(p.observedAt)),
        axisLabel: { color: "#9bb5a8" },
        axisLine: { lineStyle: { color: "rgba(232,242,237,0.2)" } },
      },
      yAxis: {
        type: "value",
        axisLabel: { color: "#9bb5a8", formatter: "${value}" },
        splitLine: { lineStyle: { color: "rgba(232,242,237,0.08)" } },
      },
      series: [
        {
          name: "价格",
          type: "line",
          smooth: true,
          showSymbol: points.length < 40,
          data: points.map((p) => p.price),
          lineStyle: { color: "#3ecf8e", width: 2 },
          areaStyle: {
            color: new echarts.graphic.LinearGradient(0, 0, 0, 1, [
              { offset: 0, color: "rgba(62,207,142,0.35)" },
              { offset: 1, color: "rgba(62,207,142,0.02)" },
            ]),
          },
        },
      ],
    });
    const fit = () => {
      const compact = narrow();
      chart.setOption({
        grid: { left: compact ? 32 : 40, right: compact ? 8 : 16, top: 24, bottom: compact ? 48 : 36 },
        xAxis: { axisLabel: { fontSize: compact ? 10 : 12, hideOverlap: true } },
      });
      chart.resize();
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(ref.current);
    return () => {
      observer.disconnect();
      chart.dispose();
    };
  }, [points]);

  if (points.length === 0) {
    return <p className="meta">还没有价格记录。</p>;
  }

  return <div className="chart" ref={ref} />;
}
