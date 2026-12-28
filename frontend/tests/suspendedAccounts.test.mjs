import test from "node:test";
import assert from "node:assert/strict";
import { sortSuspendedAccounts } from "../src/lib/suspendedAccounts.js";
test("suspended account list orders by latest detection, unknown dates last, no mutation", () => {
  const input=[
    {id:1,publisher_name:"Alpha",is_suspended_account:true,account_suspended_at:"2026-12-01T09:00:00Z"},
    {id:2,publisher_name:"Zebra",is_suspended_account:true,account_suspended_at:"2026-12-28T08:00:00Z"},
    {id:3,publisher_name:"Beta",is_suspended_account:true,account_suspended_at:null},
    {id:4,publisher_name:"Other",is_suspended_account:false,account_suspended_at:"2026-12-29"},
    {id:5,publisher_name:"Delta",is_suspended_account:true,account_suspended_at:"2026-12-28T09:00:00Z"}
  ];
  assert.deepEqual(sortSuspendedAccounts(input).map(p=>p.id),[5,2,1,3]);
  assert.deepEqual(input.map(p=>p.id),[1,2,3,4,5]);
});
