import { mock } from "node:test";
import { mockOperatorMetadata } from "./strict-operator-metadata.mjs";

const { check } = mockOperatorMetadata(mock, process.argv[2]);
await import("../../lib/strict-check-stop-history.mjs");
check();
