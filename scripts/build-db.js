// Generates a rich, multi-table Indian real-estate SQLite database.
// Tables: cities, localities, agents, properties, listings, sales.
// Deliberate data-quality quirks (spelling variants, status typos, NULLs) are
// injected so the Reflexion agent must reflect and correct its SQL.

import Database from 'better-sqlite3';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dbPath = path.resolve(__dirname, '..', 'india_realestate.db');

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');

db.exec(`
DROP TABLE IF EXISTS sales;
DROP TABLE IF EXISTS listings;
DROP TABLE IF EXISTS properties;
DROP TABLE IF EXISTS agents;
DROP TABLE IF EXISTS localities;
DROP TABLE IF EXISTS cities;

CREATE TABLE cities (
  city_id     INTEGER PRIMARY KEY,
  city_name   TEXT NOT NULL,
  state       TEXT NOT NULL,
  tier        INTEGER NOT NULL
);

CREATE TABLE localities (
  locality_id   INTEGER PRIMARY KEY,
  city_id       INTEGER NOT NULL REFERENCES cities(city_id),
  locality_name TEXT NOT NULL,
  pin_code      TEXT,
  micro_market  TEXT
);

CREATE TABLE agents (
  agent_id       INTEGER PRIMARY KEY,
  agent_name     TEXT NOT NULL,
  brokerage      TEXT NOT NULL,
  city_id        INTEGER REFERENCES cities(city_id),
  rera_reg_no    TEXT,
  commission_pct REAL,
  joined_on      TEXT
);

CREATE TABLE properties (
  property_id    INTEGER PRIMARY KEY,
  locality_id    INTEGER NOT NULL REFERENCES localities(locality_id),
  property_type  TEXT NOT NULL,
  bhk            INTEGER,
  carpet_sqft    INTEGER,
  builtup_sqft   INTEGER,
  floor_no       INTEGER,
  total_floors   INTEGER,
  age_years      INTEGER,
  furnishing     TEXT,
  facing         TEXT,
  parking        INTEGER,
  rera_approved  TEXT
);

CREATE TABLE listings (
  listing_id     INTEGER PRIMARY KEY,
  property_id    INTEGER NOT NULL REFERENCES properties(property_id),
  agent_id       INTEGER NOT NULL REFERENCES agents(agent_id),
  listing_type   TEXT NOT NULL,
  ask_price      INTEGER,
  monthly_rent   INTEGER,
  maintenance    INTEGER,
  listed_on      TEXT,
  status         TEXT
);

CREATE TABLE sales (
  sale_id        INTEGER PRIMARY KEY,
  listing_id     INTEGER NOT NULL REFERENCES listings(listing_id),
  sale_price     INTEGER NOT NULL,
  closed_on      TEXT NOT NULL,
  payment_mode   TEXT,
  buyer_city_id  INTEGER REFERENCES cities(city_id),
  loan_taken     TEXT
);
`);

// Deterministic PRNG so regenerated DBs are stable.
let seed = 20240811;
function rand() {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
}
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const randint = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
const chance = (p) => rand() < p;

const CITIES = [
  { name: 'Mumbai', state: 'Maharashtra', tier: 1 },
  { name: 'Bengaluru', state: 'Karnataka', tier: 1 },
  { name: 'Delhi', state: 'Delhi', tier: 1 },
  { name: 'Pune', state: 'Maharashtra', tier: 1 },
  { name: 'Hyderabad', state: 'Telangana', tier: 1 },
  { name: 'Chennai', state: 'Tamil Nadu', tier: 1 },
  { name: 'Gurugram', state: 'Haryana', tier: 1 },
  { name: 'Kolkata', state: 'West Bengal', tier: 1 },
  { name: 'Ahmedabad', state: 'Gujarat', tier: 2 },
  { name: 'Jaipur', state: 'Rajasthan', tier: 2 },
  { name: 'Kochi', state: 'Kerala', tier: 2 },
  { name: 'Indore', state: 'Madhya Pradesh', tier: 2 },
];

// Localities per city. Some names carry documented spelling variants (traps).
const LOCALITIES = {
  Mumbai: ['Andheri', 'Bandra', 'Powai', 'Malad', 'Thane', 'Chembur'],
  Bengaluru: ['Whitefield', 'Koramangala', 'Indiranagar', 'HSR Layout', 'Electronic City', 'Marathahalli'],
  Delhi: ['Dwarka', 'Saket', 'Rohini', 'Vasant Kunj', 'Lajpat Nagar'],
  Pune: ['Hinjewadi', 'Kothrud', 'Wakad', 'Baner', 'Viman Nagar'],
  Hyderabad: ['Gachibowli', 'Madhapur', 'Kondapur', 'Kukatpally', 'Banjara Hills'],
  Chennai: ['Adyar', 'Velachery', 'Anna Nagar', 'T Nagar', 'OMR'],
  Gurugram: ['DLF Phase 2', 'Sohna Road', 'Golf Course Road', 'Sector 56'],
  Kolkata: ['Salt Lake', 'New Town', 'Ballygunge', 'Behala'],
  Ahmedabad: ['Satellite', 'Bopal', 'Prahlad Nagar', 'Maninagar'],
  Jaipur: ['Vaishali Nagar', 'Malviya Nagar', 'Mansarovar'],
  Kochi: ['Kakkanad', 'Edappally', 'Marine Drive'],
  Indore: ['Vijay Nagar', 'Rau', 'Bhawarkua'],
};

// Canonical -> injected variants. When a variant is chosen the row keeps it,
// forcing filters to include all spellings.
const LOCALITY_VARIANTS = {
  Whitefield: ['Whitefield', 'White Field', 'Whitefld'],
  Koramangala: ['Koramangala', 'Koramangla'],
  Gachibowli: ['Gachibowli', 'Gachibowly', 'Gachbowli'],
  Andheri: ['Andheri', 'Andheri East', 'Andheri West'],
  Hinjewadi: ['Hinjewadi', 'Hinjawadi'],
  'HSR Layout': ['HSR Layout', 'HSR', 'H S R Layout'],
};

const PROPERTY_TYPES = ['Apartment', 'Villa', 'Independent House', 'Plot', 'Builder Floor', 'Studio'];
const FURNISHING = ['Furnished', 'Semi-Furnished', 'Unfurnished'];
const FACING = ['East', 'West', 'North', 'South', 'North-East', 'South-East'];
const BROKERAGES = ['Anarock', 'PropTiger', 'Square Yards', 'NoBroker', '99acres Pro', 'Homigo Realty', 'UrbanNest'];
const FIRST = ['Rahul', 'Priya', 'Arjun', 'Sneha', 'Vikram', 'Ananya', 'Karthik', 'Divya', 'Rohan', 'Meera', 'Suresh', 'Fatima', 'Aditya', 'Neha', 'Imran'];
const LAST = ['Sharma', 'Nair', 'Reddy', 'Iyer', 'Patel', 'Gupta', 'Rao', 'Khan', 'Menon', 'Joshi', 'Das', 'Kulkarni'];

// City price multiplier (rough ₹/sqft weighting).
const CITY_RATE = {
  Mumbai: 32000, Delhi: 18000, Gurugram: 14000, Bengaluru: 12000, Pune: 10000,
  Hyderabad: 9000, Chennai: 9500, Kolkata: 8000, Ahmedabad: 6500, Jaipur: 6000,
  Kochi: 7000, Indore: 5500,
};

const cityStmt = db.prepare('INSERT INTO cities (city_id, city_name, state, tier) VALUES (?,?,?,?)');
const locStmt = db.prepare('INSERT INTO localities (locality_id, city_id, locality_name, pin_code, micro_market) VALUES (?,?,?,?,?)');
const agentStmt = db.prepare('INSERT INTO agents (agent_id, agent_name, brokerage, city_id, rera_reg_no, commission_pct, joined_on) VALUES (?,?,?,?,?,?,?)');
const propStmt = db.prepare(`INSERT INTO properties
  (property_id, locality_id, property_type, bhk, carpet_sqft, builtup_sqft, floor_no, total_floors, age_years, furnishing, facing, parking, rera_approved)
  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
const listStmt = db.prepare(`INSERT INTO listings
  (listing_id, property_id, agent_id, listing_type, ask_price, monthly_rent, maintenance, listed_on, status)
  VALUES (?,?,?,?,?,?,?,?,?)`);
const saleStmt = db.prepare(`INSERT INTO sales
  (sale_id, listing_id, sale_price, closed_on, payment_mode, buyer_city_id, loan_taken)
  VALUES (?,?,?,?,?,?,?)`);

const insertAll = db.transaction(() => {
  const cityIdByName = {};
  let cid = 1;
  for (const c of CITIES) {
    cityStmt.run(cid, c.name, c.state, c.tier);
    cityIdByName[c.name] = cid;
    cid++;
  }

  const localityRows = []; // { id, cityName }
  let lid = 1;
  for (const c of CITIES) {
    for (const base of LOCALITIES[c.name]) {
      const variants = LOCALITY_VARIANTS[base];
      const name = variants ? pick(variants) : base;
      const pin = chance(0.9) ? String(randint(110001, 700099)) : null; // some NULL pins
      const micro = pick(['Prime', 'Emerging', 'Suburban', 'CBD']);
      locStmt.run(lid, cityIdByName[c.name], name, pin, micro);
      localityRows.push({ id: lid, cityName: c.name });
      lid++;
    }
  }

  const agentIds = [];
  let aid = 1;
  for (let i = 0; i < 60; i++) {
    const name = `${pick(FIRST)} ${pick(LAST)}`;
    const city = pick(CITIES).name;
    // RERA sometimes missing; commission occasionally NULL.
    const rera = chance(0.85) ? `RERA-${pick(['MH', 'KA', 'DL', 'TG', 'TN', 'HR'])}-${randint(10000, 99999)}` : null;
    const comm = chance(0.9) ? Number((1 + rand() * 2).toFixed(2)) : null;
    const joined = `20${randint(15, 24)}-${String(randint(1, 12)).padStart(2, '0')}-${String(randint(1, 28)).padStart(2, '0')}`;
    agentStmt.run(aid, name, pick(BROKERAGES), cityIdByName[city], rera, comm, joined);
    agentIds.push(aid);
    aid++;
  }

  const propRows = []; // { id, cityName, builtup }
  let pid = 1;
  for (let i = 0; i < 4200; i++) {
    const loc = pick(localityRows);
    const type = pick(PROPERTY_TYPES);
    const isPlot = type === 'Plot';
    const isStudio = type === 'Studio';
    const bhk = isPlot ? null : (isStudio ? 1 : randint(1, 5));
    const carpet = isPlot ? randint(600, 4000) : randint(350, 3200);
    const builtup = isPlot ? carpet : Math.round(carpet * (1.15 + rand() * 0.25));
    const totalFloors = isPlot ? null : randint(1, 40);
    const floorNo = isPlot ? null : randint(0, totalFloors);
    const age = randint(0, 30);
    const furnishing = isPlot ? null : pick(FURNISHING);
    const facing = pick(FACING);
    const parking = isPlot ? 0 : randint(0, 3);
    // rera_approved has a typo variant 'Aproved' and mixed case.
    const rera = pick(['Yes', 'Yes', 'No', 'yes', 'Aproved', 'Pending']);
    propStmt.run(pid, loc.id, type, bhk, carpet, builtup, floorNo, totalFloors, age, furnishing, facing, parking, rera);
    propRows.push({ id: pid, cityName: loc.cityName, builtup, type });
    pid++;
  }

  const listingRows = []; // { id, sold, askPrice, cityName }
  let liid = 1;
  for (const p of propRows) {
    const rate = CITY_RATE[p.cityName] ?? 7000;
    // listing_type variants include a 'Resale'/'Re-Sale' and 'Rent'/'Lease'.
    const listingType = pick(['Sale', 'Sale', 'Resale', 'Re-Sale', 'Rent', 'Lease']);
    const isRent = listingType === 'Rent' || listingType === 'Lease';
    const basePrice = Math.round(p.builtup * rate * (0.85 + rand() * 0.5));
    const ask = isRent ? null : basePrice;
    const rent = isRent ? Math.round(basePrice * 0.003 * (0.8 + rand() * 0.5)) : null;
    const maint = chance(0.7) ? randint(1000, 25000) : null;
    const listedOn = `20${randint(21, 24)}-${String(randint(1, 12)).padStart(2, '0')}-${String(randint(1, 28)).padStart(2, '0')}`;
    // status quirks: 'Active','Sold','Under Offer','Withdrawn' with typos.
    let status = pick(['Active', 'Active', 'Sold', 'Under Offer', 'Withdrawn', 'Actve', 'Under-Offer']);
    if (isRent && status === 'Sold') status = 'Rented';
    const agent = pick(agentIds);
    listStmt.run(liid, p.id, agent, listingType, ask, rent, maint, listedOn, status);
    const sold = !isRent && (status === 'Sold');
    listingRows.push({ id: liid, sold, askPrice: ask, cityName: p.cityName });
    liid++;
  }

  let sid = 1;
  for (const l of listingRows) {
    if (!l.sold || l.askPrice == null) continue;
    // sale price near ask, sometimes below.
    const salePrice = Math.round(l.askPrice * (0.9 + rand() * 0.12));
    const closed = `20${randint(22, 24)}-${String(randint(1, 12)).padStart(2, '0')}-${String(randint(1, 28)).padStart(2, '0')}`;
    const payment = pick(['Home Loan', 'Home Loan', 'Cash', 'Self + Loan']);
    const loan = payment === 'Cash' ? 'No' : 'Yes';
    const buyerCity = randint(1, CITIES.length);
    saleStmt.run(sid, l.id, salePrice, closed, payment, buyerCity, loan);
    sid++;
  }
});

insertAll();

const counts = ['cities', 'localities', 'agents', 'properties', 'listings', 'sales']
  .map((t) => `${t}=${db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c}`)
  .join('  ');
console.log(`Built ${dbPath}`);
console.log(counts);
db.close();
