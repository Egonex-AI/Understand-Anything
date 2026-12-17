import { loadDomainGraph, loadGraph } from "@understand-anything/core";

export function graphSource(selection: string = "structural") {
  if (selection === "structural") {
    return { filename: "knowledge-graph.json", load: loadGraph, command: "/understand" };
  }
  if (selection === "domain") {
    return { filename: "domain-graph.json", load: loadDomainGraph, command: "/understand-domain" };
  }
  throw new Error(`Invalid graph selection "${selection}". Use structural or domain.`);
}
