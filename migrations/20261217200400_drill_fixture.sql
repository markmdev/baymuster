create table private.fixture_shelters (
  code text primary key,
  name text not null,
  short_name text not null,
  public_address text not null,
  lat double precision not null,
  lon double precision not null,
  slots jsonb not null
);

create table private.fixture_households (
  case_ref text primary key,
  display_name text not null,
  street_address text not null,
  lat double precision not null,
  lon double precision not null,
  needs text[] not null,
  triage_priority smallint not null,
  case_notes text not null
);

create table private.fixture_hazards (
  key text primary key,
  label text not null,
  buffer_meters double precision not null,
  ring jsonb not null
);

alter table private.fixture_shelters enable row level security;
alter table private.fixture_households enable row level security;
alter table private.fixture_hazards enable row level security;

insert into private.fixture_shelters (code, name, short_name, public_address, lat, lon, slots) values
  ('A', 'Santa Rosa Veterans Memorial Building', 'Veterans Memorial', '1351 Maple Ave, Santa Rosa', 38.4341348, -122.7010868,
    '{"oxygen_bay": 1, "ada_cot": 1, "dialysis_transfer": 1, "general_cot": 4}'),
  ('B', 'Sonoma-Marin Fairgrounds', 'Sonoma-Marin Fairgrounds', '175 Fairgrounds Dr, Petaluma', 38.2410967, -122.6224694,
    '{"ada_cot": 1, "animal_bay": 2, "general_cot": 6}'),
  ('C', 'Finley Community Center', 'Finley Community Ctr', '2060 W College Ave, Santa Rosa', 38.4441739, -122.7492265,
    '{"oxygen_bay": 1, "general_cot": 4}'),
  ('D', 'Healdsburg Community Center', 'Healdsburg Community Ctr', '1557 Healdsburg Ave, Healdsburg', 38.6329560, -122.8743244,
    '{"animal_bay": 1, "general_cot": 4}'),
  ('E', 'Callinan Sports Center', 'Callinan Sports Ctr', '5401 Snyder Ln, Rohnert Park', 38.3446125, -122.6877288,
    '{"dialysis_transfer": 1, "ada_cot": 1, "general_cot": 4}'),
  ('F', 'Rincon Valley Library', 'Rincon Valley Library', '6959 Montecito Blvd, Santa Rosa', 38.4791006, -122.6613021,
    '{"oxygen_bay": 1, "dialysis_transfer": 1, "general_cot": 6}');

insert into private.fixture_households (case_ref, display_name, street_address, lat, lon, needs, triage_priority, case_notes) values
  ('H-01', 'Alvarez household', '14 Ridgeway Ct (synthetic)', 38.4605, -122.6960, '{oxygen_bay}', 2, 'Home O2 concentrator; needs powered bay. Mobile without aids.'),
  ('H-02', 'Okafor household', '220 Fountaingrove Pkwy (synthetic)', 38.5000, -122.6900, '{oxygen_bay,ada_cot}', 2, 'Power wheelchair and continuous O2; needs lift-accessible cot next to powered O2.'),
  ('H-03', 'Nguyen household', '81 Lomita Ave (synthetic)', 38.4700, -122.7100, '{dialysis_transfer}', 1, 'Hemodialysis Tue/Thu/Sat; next session due within 24h.'),
  ('H-04', 'Haddad household', '9 Calistoga Rd (synthetic)', 38.4900, -122.6400, '{dialysis_transfer}', 2, 'Peritoneal dialysis; supplies for 36h.'),
  ('H-05', 'Kowalski household', '402 Mark West Springs Rd (synthetic)', 38.5100, -122.7000, '{dialysis_transfer}', 3, 'Hemodialysis Mon/Wed/Fri; last session yesterday.'),
  ('H-06', 'Brennan household', '33 Badger Rd (synthetic)', 38.4850, -122.6800, '{general_cot,animal_bay}', 3, 'Guide dog.'),
  ('H-07', 'Silva household', '117 Crown Hill Dr (synthetic)', 38.5050, -122.7200, '{general_cot,animal_bay}', 3, 'Service dog for seizure alert.'),
  ('H-08', 'Patel household', '58 Rincon Ridge Dr (synthetic)', 38.4750, -122.6950, '{ada_cot}', 2, 'Walker; cannot use floor cot.'),
  ('H-09', 'Johansson household', '2 Wild Oak Dr (synthetic)', 38.4950, -122.6600, '{ada_cot}', 2, 'Manual wheelchair.'),
  ('H-10', 'Morales household', '760 Sonoma Ave (synthetic)', 38.4680, -122.6850, '{general_cot}', 4, ''),
  ('H-11', 'Chen household', '19 Brush Creek Rd (synthetic)', 38.4780, -122.7150, '{general_cot}', 4, ''),
  ('H-12', 'Abernathy household', '305 Thomas Lake Harris Dr (synthetic)', 38.4880, -122.7050, '{general_cot}', 4, ''),
  ('H-13', 'Delgado household', '48 Montecito Heights (synthetic)', 38.4980, -122.6750, '{general_cot}', 4, ''),
  ('H-14', 'Fischer household', '1100 Riebli Rd (synthetic)', 38.5150, -122.6850, '{general_cot}', 4, ''),
  ('H-15', 'Grant household', '66 Hahman Dr (synthetic)', 38.4720, -122.6500, '{general_cot}', 4, ''),
  ('H-16', 'Ito household', '7 Melita Rd (synthetic)', 38.4830, -122.6280, '{general_cot}', 4, ''),
  ('H-17', 'Lindqvist household', '25 Los Alamos Rd (synthetic)', 38.5050, -122.6500, '{general_cot}', 4, ''),
  ('H-18', 'Romero household', '140 Middle Rincon Rd (synthetic)', 38.4620, -122.6700, '{general_cot}', 4, ''),
  ('H-19', 'Whitfield household', 'On the drill perimeter line (synthetic)', 38.4600, -122.6700, '{general_cot}', 4, 'Boundary fixture: sits on the hazard edge.'),
  ('H-20', 'Ortega household', '1,450 m south of the perimeter (synthetic)', 38.444937, -122.7000, '{general_cot}', 4, 'Boundary fixture: just inside the 1,500 m warning buffer.'),
  ('H-21', 'Yamada household', '1,550 m south of the perimeter (synthetic)', 38.444037, -122.7000, '{general_cot}', 4, 'Boundary fixture: just outside the 1,500 m warning buffer.'),
  ('H-22', 'Bauer household', '18 Western Ave, Petaluma (synthetic)', 38.2500, -122.6400, '{general_cot}', 4, ''),
  ('H-23', 'Rossi household', '230 Grove St, Healdsburg (synthetic)', 38.6200, -122.8600, '{oxygen_bay}', 2, ''),
  ('H-24', 'Dubois household', '55 Spain St, Sonoma (synthetic)', 38.2930, -122.4580, '{ada_cot}', 2, '');

insert into private.fixture_hazards (key, label, buffer_meters, ring) values
  ('initial', 'Fountaingrove–Rincon Valley perimeter (drill)', 1500,
    '[[-122.735,38.515],[-122.660,38.532],[-122.610,38.498],[-122.640,38.462],[-122.700,38.458],[-122.740,38.482],[-122.735,38.515]]'),
  ('wind_shift_south', 'Wind shift south toward downtown (drill)', 1500,
    '[[-122.745,38.495],[-122.670,38.512],[-122.620,38.478],[-122.650,38.442],[-122.710,38.438],[-122.750,38.462],[-122.745,38.495]]');
