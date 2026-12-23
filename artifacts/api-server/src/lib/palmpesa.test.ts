import assert from "node:assert/strict";
import {test} from "node:test";
import {annualPrice, bearerMatches, checkoutEmail, extendYear, financeSummary,
  FINAL_FAILURES, matchProvider, normalizePhone, requestPayment, verifyPayment} from "./palmpesa";

const order = "PALMPESAV2ATEST000000000001";
const id = "K9-test-reservation";
const expected = {transaction_id:id,order_id:order,amount:30000};
const config = {token:"TEST_ONLY",callback:"https://example.test/api/central/v1/payments/palmpesa/callback"};
const data = {transaction_id:id,order_id:order,amount:30000,currency:"TZS",status:"COMPLETED",reference:"TEST-GATEWAY-REF"};
const stub = (value:unknown): typeof fetch => async () => Response.json({success:true,data:value});

test("phone normalization accepts supported Tanzanian formats only",()=>{
  for (const n of ["+255 712 345 678","0712345678","712345678","255712345678"])
    assert.equal(normalizePhone(n),"255712345678");
  for (const n of ["1234","0255123456","255812345678","070abc0000"]) assert.equal(normalizePhone(n),null);
  assert.equal(checkoutEmail("0712345678"),false);
  assert.equal(checkoutEmail("test@example.test"),true);
});
test("annual quote is integer, bounded, and not client supplied monthly amount",()=>{
  assert.equal(annualPrice("year",60000,30000),60000);
  assert.equal(annualPrice("month",2500,30000),30000);
  for (const n of [0,99,1_000_000_000,1.5,NaN]) assert.equal(annualPrice("year",n,30000),0);
});
test("renewal preserves remaining term and clamps leap day",()=>{
  const now=new Date("2026-12-01T00:00:00Z");
  assert.equal(extendYear(new Date("2028-02-29T10:00:00Z"),now).toISOString(),"2029-02-28T10:00:00.000Z");
  assert.equal(extendYear(new Date("2025-01-01"),now).toISOString(),"2027-12-01T00:00:00.000Z");
});
test("provider proof must bind transaction, order, amount, currency and reference",()=>{
  assert.ok(matchProvider(data,expected));
  for (const change of [{transaction_id:"different"},{order_id:"PALMPESAV2ATEST999999999999"},{amount:29999},{currency:"USD"},{reference:null},{status:"PAID"}])
    assert.equal(matchProvider({...data,...change},expected),null);
});
test("pending/ambiguous statuses are not completion; expiry may precede completion",()=>{
  for(const status of ["INITIATING","PENDING","AMBIGUOUS","EXPIRED"]) {
    assert.equal(matchProvider({...data,status,reference:null},expected)?.status,status);
    assert.notEqual(status,"COMPLETED");
  }
  assert.ok(FINAL_FAILURES.has("EXPIRED"));
  assert.ok(matchProvider(data,expected));
});
test("POST only returns provider acceptance and uses same server transaction and exact quote",async()=>{
  let posts=0;
  const transport:typeof fetch=async (input,init)=>{
    posts++;
    assert.equal(String(input),"https://palmpesa.co.tz/api/v2/async/payments");
    assert.equal(init?.method,"POST");
    assert.equal(init?.redirect,"error");
    const sent=JSON.parse(String(init?.body));
    assert.equal(sent.transaction_id,id);
    assert.equal(sent.amount,30000);
    assert.equal(sent.currency,"TZS");
    return Response.json({success:true,data:{...data,status:"INITIATING",reference:null}},{status:202});
  };
  const payer={phone:"255712345678",name:"Test payer",email:"test@example.test"};
  for(let i=0;i<2;i++) assert.equal((await requestPayment(config,expected,payer,transport)).status,"INITIATING");
  assert.equal(posts,2);
});
test("GET verifies the actual order and rejects spoofed completed response",async()=>{
  let calls=0;
  const transport:typeof fetch=async (input,init)=>{
    calls++;
    assert.equal(String(input),"https://palmpesa.co.tz/api/v2/async/payments/"+order);
    assert.equal(init?.method,"GET");
    assert.equal(init?.redirect,"error");
    return Response.json({success:true,data});
  };
  assert.equal((await verifyPayment(config,expected,order,transport)).status,"COMPLETED");
  await assert.rejects(verifyPayment(config,expected,order,stub({...data,amount:500})));
  await assert.rejects(verifyPayment(config,expected,"https://example.test",transport));
  assert.equal(calls,1);
});
test("lost POST response can recover only from the bound transaction and provider GET",async()=>{
  assert.equal((await verifyPayment(config,{...expected,order_id:null},order,stub(data))).order_id,order);
  await assert.rejects(verifyPayment(config,{...expected,order_id:null},order,stub({...data,transaction_id:"wrong"})));
});
test("dedicated finance bearer rejects absent, short, wrong, and malformed credentials",()=>{
  const secret="synthetic-finance-token-for-tests-0001";
  assert.ok(bearerMatches("Bearer "+secret,secret));
  for(const header of [undefined,"Bearer wrong","Token "+secret,"Bearer "+secret+"x"])
    assert.equal(bearerMatches(header,secret),false);
  assert.equal(bearerMatches("Bearer short","short"),false);
});
test("finance contract keeps exact decimal gross and unknown cash expenses separate",()=>{
  const asOf=new Date("2026-12-23T12:00:00Z");
  assert.deepEqual(financeSummary(2,"90071992547409999",1,asOf),{
    version:1,appId:"k9",asOf:asOf.toISOString(),receipts:2,grossCollections:[{currency:"TZS",amount:"90071992547409999.00"}],
    paidSubscriptions:1,paidExpenses:null,
  });
  assert.throws(()=>financeSummary(-1,"1",0));
  assert.throws(()=>financeSummary(1,"NaN",0));
});
