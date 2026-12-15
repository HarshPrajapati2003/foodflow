// Demo data for the browse -> menu -> cart flow, created THROUGH THE API (nginx :8000),
// never by SQL: ids are minted by auth-service, every rule (validation, ownership,
// lifecycle, cache invalidation) runs exactly as it would for a real client, and the
// script works against any environment that has a gateway. Safe to re-run: existing
// accounts are logged into, existing restaurants are reused.
//
//   node scripts/seed-demo.mjs                 # BASE_URL=http://localhost:8000
//   BASE_URL=http://localhost:8000 SEED_PASSWORD=... node scripts/seed-demo.mjs
const base = process.env.BASE_URL ?? "http://localhost:8000";
const password = process.env.SEED_PASSWORD ?? "FoodFlow-dev-12345"; // dev placeholder; same as the Postman environment
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, { token, body } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    const res = await fetch(base + path, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 429 && attempt < 40) { await sleep(2_000); continue; } // register/login limiter: 10/min/IP
    const json = res.status === 204 ? {} : await res.json();
    return { status: res.status, ...json };
  }
}

async function account(email, role) {
  const reg = await call("POST", "/auth/register", { body: { email, password, role } });
  if (![201, 409].includes(reg.status)) throw new Error(`register ${email}: ${reg.status} ${reg.error?.code}`);
  const login = await call("POST", "/auth/login", { body: { email, password } });
  if (login.status !== 200) throw new Error(`login ${email}: ${login.status} ${login.error?.code}`);
  return { token: login.data.accessToken, user: login.data.user, created: reg.status === 201 };
}

const RESTAURANTS = [
  {
    body: { name: "Tandoor House", description: "North Indian, clay oven classics", cuisines: ["north indian", "tandoor"], phone: "+912012345678",
      addressLine1: "45 FC Road", city: "Pune", postalCode: "411004", latitude: 18.5236, longitude: 73.8478, opensAt: "11:00", closesAt: "23:00" },
    menu: { Mains: [["Dal Makhani", 24900, true], ["Paneer Tikka Masala", 29900, true], ["Butter Chicken", 34900, false]],
            Breads: [["Garlic Naan", 6900, true], ["Tandoori Roti", 3900, true]] },
  },
  {
    body: { name: "Slice of Pune", description: "Wood-fired pizza and pasta", cuisines: ["italian", "pizza"], phone: "+912087654321",
      addressLine1: "12 Koregaon Park", city: "Pune", postalCode: "411001", latitude: 18.5362, longitude: 73.8939, opensAt: "12:00", closesAt: "23:30" },
    menu: { Pizza: [["Margherita", 29900, true], ["Pepperoni", 39900, false]], Pasta: [["Penne Arrabbiata", 27900, true]] },
  },
];

const owner = await account("demo.owner@foodflow.local", "RESTAURANT_OWNER");
const customer = await account("demo.customer@foodflow.local", "CUSTOMER");
console.log(`owner    ${owner.user.id} (${owner.created ? "created" : "existing"})`);
console.log(`customer ${customer.user.id} (${customer.created ? "created" : "existing"})`);

const mine = await call("GET", "/restaurants/mine", { token: owner.token });
const existing = new Map((mine.data?.restaurants ?? []).map((r) => [r.name, r]));
const summary = [];

for (const spec of RESTAURANTS) {
  let r = existing.get(spec.body.name);
  if (r) {
    console.log(`restaurant "${r.name}" exists: ${r.id} (${r.status})`);
  } else {
    const created = await call("POST", "/restaurants", { token: owner.token, body: spec.body });
    if (created.status !== 201) throw new Error(`create restaurant: ${created.status} ${JSON.stringify(created.error)}`);
    r = created.data.restaurant;
    const pub = await call("PATCH", `/restaurants/${r.id}/status`, { token: owner.token, body: { status: "ACTIVE" } });
    if (pub.status !== 200) throw new Error(`publish: ${pub.status} ${pub.error?.code}`);
    console.log(`restaurant "${r.name}" created and published: ${r.id}`);
    for (const [categoryName, items] of Object.entries(spec.menu)) {
      const cat = await call("POST", `/menus/${r.id}/categories`, { token: owner.token, body: { name: categoryName } });
      if (cat.status !== 201) throw new Error(`category: ${cat.status} ${cat.error?.code}`);
      for (const [name, priceMinor, isVeg] of items) {
        const item = await call("POST", `/menus/${r.id}/items`, { token: owner.token, body: { categoryId: cat.data.category.id, name, priceMinor, isVeg } });
        if (item.status !== 201) throw new Error(`item: ${item.status} ${item.error?.code}`);
      }
    }
  }
  const menu = await call("GET", `/menus/${r.id}`);
  const firstItem = menu.data?.menu.categories.flatMap((c) => c.items)[0];
  summary.push({ restaurantId: r.id, name: r.name, firstItemId: firstItem?.id, firstItem: firstItem?.name });
}

console.log("\nReady for the browse -> menu -> cart flow:");
for (const s of summary) console.log(`  ${s.name.padEnd(16)} restaurantId=${s.restaurantId}  itemId=${s.firstItemId} (${s.firstItem})`);
console.log(`\nPostman: set restaurantId / itemId above, log in as demo.owner@foodflow.local or demo.customer@foodflow.local.`);
