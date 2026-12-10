import {
  CLASS_POINT,
  CLASS_SOLIDS_POINT,
  contribute,
  definePack,
  ELEMENT_KIND_POINT,
  IFC_IMPORT_RULE_POINT,
  IFC_RELATION_POINT,
  type Pack,
} from "@permitzip/bim-pack/runtime";
import {
  RC_CLASS_SOLIDS,
  RC_CLASSES,
  RC_ELEMENT_KINDS,
  RC_IFC_IMPORT_RULES,
  RC_IFC_RELATIONS,
} from "./elements";
import { RC_MANIFEST } from "./ids";

/**
 * `@permitzip/bim-pack-rc`: standalone Reinforced Concrete & Rebar add-on pack
 * built strictly through MutinyBIM's versioned add-on contract (`@permitzip/bim-pack/runtime`).
 */
export const RC_PACK: Pack = definePack(RC_MANIFEST, [
  contribute(CLASS_POINT, RC_CLASSES),
  contribute(ELEMENT_KIND_POINT, RC_ELEMENT_KINDS),
  contribute(CLASS_SOLIDS_POINT, RC_CLASS_SOLIDS),
  contribute(IFC_IMPORT_RULE_POINT, RC_IFC_IMPORT_RULES),
  contribute(IFC_RELATION_POINT, RC_IFC_RELATIONS),
]);
