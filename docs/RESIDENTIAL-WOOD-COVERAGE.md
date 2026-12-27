# Residential wood coverage

One row per capability. Read [Residential wood structures](RESIDENTIAL-WOOD.md)
first. Update a row in the same change that alters it.

**Status** is Complete (built and tested within the limits named), Partial, or
Not started. Every decision here is the implementing agent's and is
**proposed** until the owner approves it. Independent engineering check: none
recorded.

## Loads and members

| Capability | What there is, and its tests | Status | Limits | Decision and why |
| --- | --- | --- | --- | --- |
| Concentrated loads on walls | `gravity-transfer/`, stud packs in `wood-framing/`; `gravity-transfer-model`, `gravity-path-members` | Complete | Plies share a centred load. A load off the pack's centre is a warning, and the engineer states the eccentricity | The path proposes a pack and never assumes one stud carries the load |
| Studs, posts and packs with bending | `struct.wood_beam_column`; `wood-beam-column` | Complete | Rectangular sections | One calc for studs, jacks and packs, so they can't disagree |
| Truss reactions | `truss-reactions.ts`; `gravity-path-members`, `showcase-load-path-s624` | Complete | Horizontal reactions stop at the bearing, with a finding | Entered as the supplier states them, by case. None is worked out |
| Truss analysis | None | Not started | Members and plates aren't checked | See [Trusses](#trusses) |
| Load combinations | `wood-member/load-combinations.ts`; `wood-member` | Complete | ASCE 7-16 and 7-22, 2.3.1, 2.4.1 and 2.4.5. No official copy of 7-22 was read; compare it | The two winds are separate cases, so an uplift never cancels a downward wind |
| Several supports, overhangs, patterns | `beam-analysis.ts`; `beam-analysis`, `gravity-continuous` | Complete | Prismatic, on rigid or stated spring supports | Stiffness method, checked against closed-form answers |
| Engineered wood | `member-material.ts`; `wood-member` | Partial | Holes are judged where a service passes ([below](#connections-spaces-and-services)), not in the member check. Tapers aren't checked. All values are stated | No maker's table is in the code |
| NDS 2024 | `nds-cite.ts`, `nds-edition.ts`; `wood-design-calcs`, `wood-connection` | Partial | `struct.wood_beam` takes 2018 only and refuses 2024 | Each edition cites its own clauses. Neither stands in for the other |
| Product library | `wood-products/`; `wood-products`, `wood-products-model`, `showcase-wood-products-s626`. A catalog keeps lumber and engineered wood values with their document, revision and terms | Complete | Every value is entered by the project; none is in the code. A new revision marks each design that used it stale and changes none | A design keeps its own copy of a record, so a catalog edit can't change a finished calculation |

## Framing

| Capability | What there is, and its tests | Status | Limits | Decision and why |
| --- | --- | --- | --- | --- |
| Whole-house setup | `house-framing/`; `house-framing`, `house-framing-dialog`, `showcase-house-setup-s625` | Complete | Sawn stock at the stated sizes; the longest joist is the engineer's number. A post that stands in no wall needs a footing, which is named and not added. Corners drawn face to face are left to frame by hand | It tries arrangements with the readers that draw and check framing, so a proposal can't pass and then fail to frame. What is framed already is kept |
| Wall details | `wood-framing/`; `wall-framing`, `wall-framing-details` | Partial | Rake walls; a pocket's beam load isn't in the gravity path (use a stud pack) | Corner, tee, splice, backing and pocket details are framed only as stated |
| Floor openings | `wood-floor/`; `floor-framing`, `gravity-cantilever` | Partial | Curved edges, sloped floors, edges nearly along the joists; framing to a skewed hole's own edges | |
| Roof shapes | `wood-roof/`; `roof-framing-members`, `joined-roofs`, `joined-roofs-model` | Partial | One gable, hip or shed per roof element, joined where they cross. Dormer walls standing on rafters aren't carried and are reported. A valley rafter and jacks go into the gravity path; the skew in their hangers isn't checked | Crossing roofs are framed as one set, by valley rafters or built over on plates |
| Hips, ties and purlins | `rafter-ties.ts`, `gravity-transfer/`; `rafter-ties`, `joined-roofs-model` | Partial | Tie force leaves out the overhang's relief, so it is high. A tie check isn't saved as a design record. Axial force in a sloped member isn't checked. A purlin under a roof on a ridge board isn't split, with a warning | Collar ties are never counted as rafter ties |
| Prescriptive bracing | `wall-bracing/`; `wall-bracing`, `alternate-panels` | Partial | Panel connections (R602.10.8) and supports (R602.10.9), SDC E, wind of 140 mph or more, a townhouse in SDC D with veneer above the first story | Portal frames, veneer, cripple walls and angled walls come from the portal frame branch |

## Wind and seismic

| Capability | What there is, and its tests | Status | Limits | Decision and why |
| --- | --- | --- | --- | --- |
| Shear walls and diaphragms | `lateral/`; `lateral-engine`, `lateral-sdpws`, `lateral-stories` | Partial | SDPWS 2021. Forces are the engineer's. No deflection with force transfer or a diaphragm with an opening; no rigid diaphragm analysis; no gypsum-only wall | A drift with a part missing is refused, since half a drift looks like a pass |

## Connections, spaces and services

| Capability | What there is, and its tests | Status | Limits | Decision and why |
| --- | --- | --- | --- | --- |
| Connectors | `connectors/`, `struct.wood_connected_member`; `connectors`, `connector-model`, `wood-connected-member` | Partial | The wood member is checked where the engineer states it: net section, tear-out (Appendix E) and shear near the end. Load across the grain and an off-centre pull are named, not worked out | The worse of the product and the wood counts. A connection whose wood nobody stated is never called good on both sides |
| Anchors in concrete | `struct.wood_anchorage`, `aci-anchors.ts`; `wood-anchorage`, `connector-model`, `showcase-wood-products-s626` | Partial | ACI 318-19, cast in, strength level. Incomplete, with the mode named: seismic design in SDC C to F (17.10), a hooked bolt's pullout, post-installed anchors, brittle steel, eccentric groups. The licensed text wasn't read: the clauses are from reproduced and secondary copies | It shares the pad footing assembly's equations. ASD loads are never converted |
| Fire blocking | `fire-blocking/`; `fire-blocking`, `concealed-spaces` | Partial | No rating is worked out: a listed assembly you supply is compared with what it is for. The lining's joints, fasteners and finish. A knee wall is checked as any framed wall | Spaces with no element are stated by the engineer, never guessed |
| Services through framing | `framing-cuts/`; `wood-framing-cuts`, `wood-service-contacts`, `showcase-service-coordination-s627` | Partial | The strength of a member with a hole in it; a wall solid modeled beside its framing still clashes | One name for each contact, given by the wood check. The shared clash check asks it which pairs are settled, so no trade is named there |
| Holes in engineered wood | `framing-cuts/hole-rules.ts`, `hole-rules-from-catalog.ts`; `wood-service-contacts`, `wood-products` | Partial | Judged only by the maker's rows, stated or taken from a product catalog. A member that runs past a support or over a middle one is left as insufficient. A new catalog revision doesn't change rows already on a framing set | Where a hole table measures differently, the safe side is taken; a zone given in words is left out and named |
| Services through trusses | `framing-cuts/truss-contacts.ts`; `wood-service-contacts` | Partial | A truss redrawn by hand stays with the shared clash check | Any contact with a member or plate is refused and names the supplier |
| Route suggestions round framing | `kit-service-routes.ts`; `wood-service-routes` | Partial | One straight run with fixed ends and square turns; no riser, branch or flexible run | Reuses the kernel's path search and route command. Nothing is applied without a person's approval |
| Framing across two models | `shared-site-clashes.ts`; `wood-shared-site` | Partial | I-joist floors, saved parts and round runs by a box; linked IFC services not compared with members | |
| Lumber to buy | `lumber-order/`, `wood-order/`; `stock-plan`, `lumber-order-model`, `wood-framing-cuts` | Partial | No prices, sheathing or fasteners. Not in the procurement ledger, which refuses lines tied to model elements | One cutting planner. The quick list and the order can't disagree; the order keeps species, grade and treatment apart |

## Drawings, status and quantities

| Capability | What there is, and its tests | Status | Limits | Decision and why |
| --- | --- | --- | --- | --- |
| Sheets and schedules | S-608 to S-618, S-624 to S-639 and their Showcase tests | Partial | Fabrication details, truss shop drawings and nailing schedules aren't drawn | A refused calculation prints INCOMPLETE and its reason, never a ratio or a zero |
| Status of a whole house | `wood-house/house-status.ts`; `wood-house-model`, `showcase-wood-house-status` | Complete | It repeats what each set and check says and works out nothing itself. A stage passes only for what was modelled | The worst state counts for the house. A stage nobody started, and a house with no services modelled, are not passes |
| Material takeoff | `wood-house/house-takeoff.ts`; the same two tests | Partial | No prices, panel layout, nails, truss plates or concrete. Waste is only the spare the lumber order states | It repeats the lumber order's plan instead of counting again. Hardware listed by two sets at one place is counted once. What can't be counted is listed with its reason |

## Trusses

Nothing here checks a truss's members or plates. The analysis itself is
ordinary, but a member check needs the supplier's lumber values, and a plate
check needs the plate maker's tested values and the truss plate standard. The
project holds neither. An analysis with no plate check would look like a truss
design and not be one, so the truss stays the supplier's.

## What is blocked, and by what

| Not built | What it needs |
| --- | --- |
| Checking a truss's members and plates | The supplier's lumber values, the plate maker's tested values and the truss plate standard |
| Seismic design of anchors, post-installed anchors, a hooked bolt's pullout | The licensed ACI 318-19 text, and each anchor's qualification report |
| Comparing the ASCE 7-22 combinations and the anchor equations with their source | An official copy of each |
| Any manufacturer's ratings in the box | The maker's permission. The catalog takes the values you enter |

## Compared with the open-source plugins

Read as source on 2026-12-26, for ideas only. No code or table was copied. All
are under the MIT licence. `kruschdev/pascal-plugin-structural` couldn't be
reached, so the copy that names it as author was read.

| | [Bones](https://github.com/pascalorg/plugin-bones) at `cdd3dab0` | [Pascal Structural](https://github.com/Juanmaes83/pascal-plugin-structural) at `470f5bea` | Here |
| --- | --- | --- | --- |
| What it is | A framing drafter that labels its limits | Beam arithmetic on loads it assumes | Checks on loads and values the engineer states, with their sources |
| Framing a house in one step | Yes, always worked out from the walls | Yes. Running it again deletes edits | Proposed with reasons, stored when approved; what is framed is kept |
| Roofs | Valleys, hips, collar ties | Ridge and rafters in 3D | Valleys, hips, jacks, ties and purlins, and their loads |
| Member design | None. Spans from tables | Bending, shear, deflection and column buckling | NDS 2018 and 2024, several spans, uplift, axial load with bending |
| Loads to the ground | None | Connections only, with set reactions | Each load case from roof to footing, with equilibrium shown |
| Wind and seismic | Lists braced panels, and says lengths aren't verified | A percentage with no source; set hold-down forces | Prescriptive bracing on stated table lengths, and SDPWS walls and diaphragms |
| Connections | Uplift hardware placed | Capacities listed, not compared with demand | Product, wood and anchor each checked against the reaction |
| Lumber and hardware lists | Stock lengths, waste, sheets and fasteners | Priced list | Stock lengths, board feet, areas, connectors and anchors. **Behind both: no fasteners, sheets or prices** |
| Light-gauge steel, masonry | Yes | No | Outside this wood program |

The same author's plumbing, HVAC and electrical plugins, at `5715b42c`,
`a9d6d186` and `359ce3b9`, share a routing kernel at `73ee7767`. It keeps runs
inside stud bays and plenums, and prices the parts of every trade in one list.
In the parts read, framing bores get sleeves, plates and a note. Here each hole is
measured against the member it goes through, and an engineered member against
its maker's rows. **They route whole systems by themselves. Here one straight run at a
time gets another way round the framing, for a person to approve.** Their
surfaces plugin (`e0f2deb0`) and catalog (`69125ec6`) hold finishes and
furnishings and were only listed.
