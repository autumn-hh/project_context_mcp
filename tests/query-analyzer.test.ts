import { describe, expect, it } from "vitest";
import { analyzeQuery } from "../src/search/query-analyzer.js";

describe("file query analysis", () => {
  it.each([
    ['文件和记忆如何检索', 'findFiles'], ['如何召回记忆节点', 'recallMemories'],
    ['上下文预算怎样调整', 'packCompact'], ['采集的详情多久过期', 'detailSession'],
  ])('expands conversational queries %s', (query, symbol) => {
    expect(analyzeQuery(query).expandedTerms).toContain(symbol);
  });
  it("extracts business terms, preferring compound fields over generic payment hints", () => {
    expect(analyzeQuery("帮我修改订单管理页面，增加一个支付时间筛选的功能，同时支持导出")).toEqual({
      intent: "modify",
      terms: ["订单", "支付时间", "筛选", "导出"],
      expandedTerms: ["order", "payTime", "paidAt", "pay_time", "filter", "export"],
    });
  });

  it("preserves identifiers before adding split parts", () => {
    expect(analyzeQuery("find HTTPOrderDTO paid_at order-list").terms).toEqual([
      "HTTPOrderDTO", "paid_at", "order-list", "http", "order", "dto", "paid", "at", "list",
    ]);
    expect(analyzeQuery("订单 Order").expandedTerms).toEqual([]);
  });

  it.each(["src/订单/支付时间.ts", "OrderService.java", "src\\fix\\order-list.ts"])("keeps %s intact", path => {
    expect(analyzeQuery(path)).toEqual({ intent: "locate", terms: [path], expandedTerms: [] });
  });

  it("bounds search fan-out and preserves unknown domains", () => {
    expect(analyzeQuery("   ?  ").terms).toEqual([]);
    expect(analyzeQuery("add").terms).toEqual(["add"]);
    expect(analyzeQuery("帮我找到入库单的逻辑").terms).toEqual(["入库单"]);
    const result = analyzeQuery("订单 支付时间 支付状态 导出 商品 库存 退款 用户 登录 权限 支付 筛选 其他");
    expect(result.terms).toHaveLength(12);
    expect(result.expandedTerms).toHaveLength(8);
  });

  it("recognizes task intent independently from keyword expansion", () => {
    expect(analyzeQuery("修改支付时间会影响哪些文件").intent).toBe("impact");
    expect(analyzeQuery("为什么订单状态更新失败").intent).toBe("debug");
    expect(analyzeQuery("新增退款功能").intent).toBe("develop");
    expect(analyzeQuery("explain getOrder").intent).toBe("explain");
  });
});
