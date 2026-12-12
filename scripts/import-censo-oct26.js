// Import the October 2026 census (the two Google Forms built by
// scripts/forms/) into the group JSONs, the associated-researchers list and
// the people/group photos.
//
//   node scripts/import-censo-oct26.js            # write everything
//   node scripts/import-censo-oct26.js --dry-run  # report only, write nothing
//   node scripts/import-censo-oct26.js --dir=data/censo_oct26   # another export
//
// Inputs live in data/censo_oct26*/ and are NOT in git (they carry personal
// emails and CV links): the two .xlsx response sheets exported from Forms,
// plus the Drive upload folders FotosIndividuales/ and CaratulaWeb/. Each
// later export is a superset of the earlier ones (the forms stayed open), so
// the default is the latest: censo_oct26_extension_4 (December 2026). An
// export may carry only one of the forms: whatever it lacks (a sheet, a photo)
// is taken from the newest earlier data/censo_oct26*/ that has it.
//
// The form is the source of truth for every field a group actually answered.
// A field left empty, or filled with a placeholder ("x", "NNN", "FALTA
// DESCRIPCION", ...), keeps the content the site already had. People who did
// not fill the person form stay on their group's roster untouched.
//
// Every editorial decision (how a name or position is published, which photo
// belongs to whom) is an explicit table below, so the import can be reviewed
// and rerun. After running it, regenerate citations for the new DOIs with
// `node scripts/resolve-dois.js`.
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");

const ROOT = path.join(__dirname, "..");
const DIR_ARG = process.argv.find((a) => a.startsWith("--dir="));
const CENSO = DIR_ARG
  ? path.resolve(DIR_ARG.slice("--dir=".length))
  : path.join(ROOT, "data", "censo_oct26_extension_4");
// The chosen export first, then every earlier one, newest first.
const SOURCES = [
  CENSO,
  ...fs
    .readdirSync(path.join(ROOT, "data"))
    .filter((d) => d.startsWith("censo_oct26"))
    .map((d) => path.join(ROOT, "data", d))
    .filter((d) => d !== CENSO && d < CENSO)
    .sort()
    .reverse(),
];
const GROUPS_DIR = path.join(ROOT, "src", "content", "groups");
const ASOCIADOS_FILE = path.join(ROOT, "src", "content", "asociados.json");
const PEOPLE_OUT = path.join(ROOT, "public", "images", "people");
const COVERS_OUT = path.join(ROOT, "public", "images", "groups");
const DRY_RUN = process.argv.includes("--dry-run");

// ---------------------------------------------------------------------------
// Minimal .xlsx reader: a zip of XML parts. Only what Forms exports is
// handled — one sheet, shared strings and inline strings.
// ---------------------------------------------------------------------------
function unzip(file) {
  const buf = fs.readFileSync(file);
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = {};
  for (let i = 0; i < count; i++) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    const dataStart = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(dataStart, dataStart + size);
    entries[name] = method === 8 ? zlib.inflateRawSync(raw) : raw;
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

const decodeXml = (s) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
const textRuns = (xml) => decodeXml([...xml.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => m[1]).join(""));

function readSheet(file) {
  const zip = unzip(file);
  const sst = zip["xl/sharedStrings.xml"]?.toString("utf8") ?? "";
  const shared = [...sst.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => textRuns(m[1]));
  const xml = zip["xl/worksheets/sheet1.xml"].toString("utf8");
  const rows = [...xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].map((r) => {
    const row = [];
    for (const c of r[1].matchAll(/<c r="([A-Z]+)\d+"([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const col = [...c[1]].reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1;
      const v = (c[3] ?? "").match(/<v>([\s\S]*?)<\/v>/);
      if (/t="s"/.test(c[2]) && v) row[col] = shared[+v[1]];
      else if (/t="inlineStr"/.test(c[2])) row[col] = textRuns(c[3]);
      else if (v) row[col] = decodeXml(v[1]);
    }
    return row;
  });
  const [header, ...data] = rows;
  return data.map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? "").trim()])));
}

// Drive downloads may name files in NFD (decomposed accents) and macOS
// screenshots carry a narrow no-break space, so look files up by a
// normalized form instead of joining the path directly.
function censoFile(dir, name) {
  const key = (s) => s.normalize("NFC").replace(/[\s  ]+/g, " ");
  const want = key(name);
  // An export may also carry the uploads loose, next to the sheets.
  for (const src of SOURCES) {
    for (const d of [path.join(src, dir), src]) {
      if (!fs.existsSync(d)) continue;
      const found = fs.readdirSync(d).find((f) => key(f) === want);
      if (found) return path.join(d, found);
    }
  }
  throw new Error(`Missing ${dir}/${name}`);
}

const sheetPath = (prefix) => {
  for (const src of SOURCES) {
    const name = fs.readdirSync(src).find((f) => f.startsWith(prefix) && f.endsWith(".xlsx"));
    if (name) return path.join(src, name);
  }
  throw new Error(`No "${prefix}*.xlsx" in ${SOURCES.join(", ")}`);
};

// ---------------------------------------------------------------------------
// Form option -> group slug. "Otros" goes to the associated-researchers page.
// ---------------------------------------------------------------------------
const GROUP_SLUGS = {
  "Biofisicoquímica": "bfq",
  "Modelado Molecular, Bioinformática e IA (MMBAI)": "danslab",
  "Biomecánica y Análisis del Movimiento (LIBiAM)": "libiam",
  "Ecología Fluvial": "ecologiafluvial",
  "Ecología y Comportamiento de Fauna Silvestre (ECoFauna)": "ecologia-vertebrados",
  "Genética Molecular Humana": "lgmh",
  "Genómica y Bioinformática": "ugb",
  "Inmunología y Biotecnología (LIB)": "inmunologia-biotecnologia",
  "Investigación y Desarrollo de Moléculas Bioactivas": "moleculas-bioactivas",
  "Producción y Reproducción de Rumiantes": "rumiantes",
  "Virología Molecular": "virologiamolec", // name in the October 2026 forms
  "Virología": "virologiamolec", // renamed afterwards
  "Vectores y Enfermedades Transmitidas": "vyet",
  "Fisiología": "fisiologia",
  "Histología": "histologia",
  "Anatomía": "anatomia",
  "Otros (grupo aún no formado, sin grupo, asociado, etc)": "asociados",
};

// Groups that first appear with this census. Anatomía answered neither form,
// so it gets a "page in preparation" stub.
const NEW_GROUPS = {
  fisiologia: { name: { es: "Fisiología", en: "Physiology" }, lead: "Alejo Rodriguez" },
  histologia: { name: { es: "Histología", en: "Histology" }, lead: "PhD. Andres Di Paolo" },
  anatomia: { name: { es: "Anatomía", en: "Anatomy" }, pending: true },
};

// Rows of the person form that repeat an earlier row for the same group.
const DUPLICATE_ROWS = new Set(["moleculas-bioactivas|MSc. Krislly R. Ramírez"]);

// People who sent the form again under the same name: only their latest row
// counts (Serrana Ambite resent hers with a new photo, December 2026).
const RESUBMITTED = new Set(["ecologiafluvial|Serrana Ambite"]);

// Person-form row -> the existing roster entry it updates, when the names are
// too different to match automatically.
const MATCH_OVERRIDES = {
  "danslab|Santiago P. Alvariza": "Lic (candidate). Santiago Pintos",
};

// Rows filed under a different group than the one picked in the form.
// Sofía Almirón chose "Otros", but her thesis is supervised in MMBAI, whose
// roster already lists her.
const GROUP_OVERRIDES = {
  "Sofía Almirón": "danslab",
};

// People who left: removed from the roster on every run, so a re-import can
// never bring them back. Matched by name (see samePerson).
const DEPARTED = {
  bfq: ["Valentina Seballos"],
  libiam: ["Angelina Racedo", "Matías De Pablo", "Ramiro Chumino", "Germán Pequera", "Gabriel Fábrica"],
  rumiantes: ["Daniel Fernández Abella", "Carolina Realini", "Jorge Gil Laureiro", "Silvia Sterla", "Alfredo Minutti"],
  "moleculas-bioactivas": ["Tatiana Sapotiti"],
  vyet: ["Sergio Bermúdez", "Valentín Bazzano"],
  ecologiafluvial: ["Laura Lima", "Hiroyuki Kinoshita", "Sebastián Lucciano", "Ana Lucía Mary"],
};

// Corrections the groups sent after the forms closed (by email, November
// 2026). Applied after the forms on every run, and only when not already
// present, so they survive a re-import of a newer export.
const VIROLOGIA_BSL3 =
  "Virología: aspectos epidemiológicos y la importancia del laboratorio de bioseguridad de nivel 3 (BSL-3) (cada dos años)";
// People who never sent the person form but whose entry is already current
// (taken from the group's own website): not reported as missing.
const ACCEPTED_WITHOUT_FORM = {
  danslab: ["Leandro Grille", "Gastón Leal"], // from danslab.xyz/members
};

const AMENDMENTS = {
  // Listed as a doctoral student only, not under his staff position.
  rumiantes: {
    // Oscar Irabuena teaches it as part of the LIB, where it is listed as
    // "Inmunología, Médico/a Veterinario/a" (no longer "Inmunología básica").
    dropTeaching: ["Inmunología básica"],
    // All of them hold a doctorate; the form only gave Cuadro's.
    collaboratorNames: {
      "Camila García Pintos": "Dra. Camila García Pintos",
      "Alejo Menchaca": "Dr. Alejo Menchaca",
      "Gabriel Bó": "Dr. Gabriel Bó",
      "Milo C. Wiltbank": "Dr. Milo C. Wiltbank",
    },
    memberTitles: {
      "Zully Hernández Russo": "Docente asociada al equipo (Profesora Adjunta de Facultad de Veterinaria, Gdo 3, 40 hs/sem)",
    },
  },
  bfq: {
    memberTitles: {
      "Deborah Keszenman": "Docente Libre Honoraria (Responsable del Lab. de Radiobiología Médica y Ambiental)",
    },
    // The December 2026 form repeated the summary as the overview; the
    // previous overview stays (decided by the DCB).
    researchIntro:
      "El Grupo de Biofisicoquímica comprende un laboratorio de Biomembranas y uno de Radiobiología. Se han ido entrelazando temas que vinculan membranas biológicas, transportadores, daño oxidativo del ADN, y más recientemente la poli-ADP-ribosilación.",
  },
  lgmh: {
    // The group's correction after the December 2026 form: her undergraduate
    // thesis is supervised by Julio da Luz, not Ana María Soler.
    addMembers: [
      {
        name: "Pierina Umpierre",
        title: "Ayudante contratado (Gdo 1, 30 hs/sem)",
        thesis: {
          level: "grado",
          program: "Licenciatura en Biotecnología, CENUR Litoral Norte",
          advisors: "Dr. Julio da Luz",
        },
      },
    ],
  },
  // Professional degrees as the group publishes them.
  "moleculas-bioactivas": {
    memberNames: {
      "Carla Palermo": "BQ. Carla Palermo",
      "Lucía Thomas": "BQ. Lucía Thomas",
      "Juan Diego Llona": "Bach. Juan Diego Llona",
      "Inés Telles": "Quím. Inés Telles",
      "Rachel Ramos Granja": "Lic. Rachel Ramos Granja",
    },
  },
  // ECoFauna has two areas (Ecología, Comportamiento); both funded projects
  // are Comportamiento's, and a bare "Responsable" read as the lead's.
  "ecologia-vertebrados": { projectRoles: "Área Comportamiento" },
  danslab: {
    memberTitles: { "MSc. Rafael Sauto": "Estudiante de Doctorado en Ciencias Agrarias" },
    // Her intermediate internship was here; her thesis is with the LIB
    // (Andrea Texo, December 2026), so it is listed there instead.
    addMembers: [
      {
        name: "Bach. Paulina Boiani",
        title: "Pasante de grado (pasantía intermedia, orientación: Dr. Germán Traglia)",
        thesis: undefined,
      },
    ],
  },
  ecologiafluvial: {
    // Sofia Acosta joined as a member in December 2026.
    dropCollaborators: ["Edgardo Bevilaqva", "Patricia Sandes", "Sofia Acosta"],
  },
  virologiamolec: {
    // Its short name for the BSL-3 course LIB lists in full.
    renameTeaching: { "PEDECIBA Curso de Bioseguridad y virología (cada dos años).": VIROLOGIA_BSL3 },
    addTeaching: [
      { es: "Biología Molecular. Licenciatura en Biotecnología", levels: ["grado"] },
      { es: "Introducción a las Ciencias Biológicas I y II. Ciclo Biología-Bioquímica", levels: ["grado"] },
      { es: "Seminarios de Introducción a la Biología II, CBB", levels: ["grado"] },
    ],
  },
  "inmunologia-biotecnologia": {
    // The LIB asked to drop its "Comunidad y territorio" outreach.
    dropOutreachKinds: ["comunidad"],
    addMembers: [
      {
        name: "Bach. Paulina Boiani",
        title: "Estudiante de Licenciatura en Biología Humana",
        photo: "/images/people/paulina-boiani.jpg",
        thesis: {
          level: "grado",
          program: "Licenciatura en Biología Humana, CENUR Litoral Norte",
          advisors: "MSc. Oscar Irabuena, Lic. Andrea Texo",
        },
      },
    ],
    renameTeaching: {
      "Virología: aspectos epidemiológicos y la importancia del laboratorio de bioseguridad de nivel 3 (BSL-3)": VIROLOGIA_BSL3,
    },
  },
  ugb: {
    addTeaching: [{ es: VIROLOGIA_BSL3, levels: ["posgrado"] }],
    addProjects: [
      {
        title:
          "Susceptibilidad de las variantes del VIH circulantes en América Latina a anticuerpos ampliamente neutralizantes: implicaciones para la prevención y el tratamiento",
        funder: "CNPq, Programa PROSUL Pepe Mujica",
        period: "2026–2030",
        role: "Integrante del equipo; Daiana Mir, responsable del nodo uruguayo",
      },
    ],
    // Newest first, ahead of the ten chosen in the form.
    addPublications: ["10.1002/jia2.70157", "10.1016/j.meegid.2026.106047"],
    // The group's own data for these two wins over their person forms
    // (full names, co-advisors); the forms still supply photo and links.
    addMembers: [
      {
        name: "Bach. Josefina Peralta Fasana",
        title: "Estudiante de Licenciatura en Biología Humana",
        photo: null,
        thesis: {
          level: "grado",
          program: "Licenciatura en Biología Humana, UdelaR",
          advisors: "Dra. Daiana Mir, Dr. Julio da Luz",
        },
      },
      {
        name: "Lic. Ricardo Sebastián Chacón Leiva",
        title: "Estudiante de Maestría en Bioinformática",
        photo: null,
        thesis: {
          level: "maestria",
          program: "PEDECIBA Bioinformática",
          advisors: "Dra. Daiana Mir, Dra. Ana María Soler, Dra. Rosa Flieller",
        },
      },
    ],
  },
};

function applyAmendments(group, { citations, report }) {
  const a = AMENDMENTS[group.slug];
  if (!a) return;
  if (a.dropCollaborators && group.collaborators) {
    group.collaborators = group.collaborators.filter(
      (c) => !c.name || !a.dropCollaborators.some((n) => samePerson(c.name, n))
    );
  }
  if (a.renameTeaching && group.teaching) {
    for (const e of group.teaching) {
      const to = a.renameTeaching[e.es];
      if (to) Object.assign(e, { es: to, en: "" });
    }
  }
  for (const entry of a.addTeaching ?? []) {
    group.teaching ??= [];
    if (!group.teaching.some((e) => e.es === entry.es)) group.teaching.push({ es: entry.es, en: "", levels: entry.levels });
  }
  for (const project of a.addProjects ?? []) {
    group.currentProjects ??= [];
    if (!group.currentProjects.some((p) => p.title === project.title)) group.currentProjects.push(project);
  }
  const newPubs = (a.addPublications ?? [])
    .filter((doi) => !(group.publications ?? []).some((p) => p.doi?.toLowerCase() === doi.toLowerCase()))
    .map((doi) => ({ doi, citation: citations.get(doi.toLowerCase()) ?? `doi:${doi}` }));
  if (newPubs.length) group.publications = [...newPubs, ...(group.publications ?? [])];
  for (const c of group.collaborators ?? []) {
    const to = c.name && a.collaboratorNames?.[c.name];
    if (to) c.name = to;
  }
  if (a.dropOutreachKinds && group.outreach) {
    group.outreach = group.outreach.filter((o) => !o.kinds.some((k) => a.dropOutreachKinds.includes(k)));
  }
  if (a.dropTeaching && group.teaching) {
    group.teaching = group.teaching.filter((e) => !a.dropTeaching.includes(e.es));
  }
  if (a.projectRoles) for (const p of group.currentProjects ?? []) p.role = a.projectRoles;
  for (const [name, to] of Object.entries(a.memberNames ?? {})) {
    const p = [group.lead, group.coLead, ...group.members].find((m) => m && samePerson(m.name, name));
    if (p) p.name = to;
    else report.push(`${group.slug}: enmienda para ${name}, que no está en el grupo`);
  }
  for (const [name, title] of Object.entries(a.memberTitles ?? {})) {
    const p = [group.lead, group.coLead, ...group.members].find((m) => m && samePerson(m.name, name));
    if (p) p.title = title;
    else report.push(`${group.slug}: enmienda para ${name}, que no está en el grupo`);
  }
  if (a.researchIntro && group.researchLines) group.researchLines.intro = { es: a.researchIntro, en: "" };
  for (const person of a.addMembers ?? []) {
    const roster = [group.lead, group.coLead, ...group.members].filter(Boolean);
    const found = roster.find((p) => samePerson(p.name, person.name));
    if (found) {
      Object.assign(found, { name: person.name, title: person.title, thesis: person.thesis });
      continue;
    }
    group.members.push(structuredClone(person));
    report.push(`${group.slug}: nuevo integrante ${person.name} (enmienda)`);
  }
}

// Exact strings the forms still use for the group renamed after the census
// (Virología Molecular -> Virología), fixed wherever they land.
const TEXT_FIXES = [
  ["Ward College", "Bard College"],
  ["Rhipicephalus microplus (Inés, Maca-Rosina Silva responsable).", "Rhipicephalus microplus (Responsables: Inés Telles, Macarena Eugui, Rosina Silva)."],
  ["Laboratorio de virología molecular, CENUR Litoral Norte, UdelaR", "Laboratorio de Virología, CENUR Litoral Norte, UdelaR"],
  ["Laboratorio de Virología Molecular DCB", "Laboratorio de Virología DCB"],
  // December 2026 resubmissions (LGMH, Biofisicoquímica): cut-off title, typos.
  ["poblaciones humanas de Uruguay (\"", "poblaciones humanas de Uruguay\""],
  ["Ciclo Inicial Optátivo", "Ciclo Inicial Optativo"],
  ["Curso Hemoterapía", "Curso de Hemoterapia"],
  ["PEDECIBA Quimíca", "PEDECIBA Química"],
  ["epitelio a meséquima", "epitelio a mesénquima"],
  ["Facultad de CIencias", "Facultad de Ciencias"],
  ["Despegue CIentífico", "Despegue Científico"],
  ["Grupo de BIofisicoquímica", "Grupo de Biofisicoquímica"],
  // The site writes every master's degree as MSc. (DCB, December 2026).
  ["Mag. ", "MSc. "],
  ["exportcvuy.anii.org.uy//cv/", "exportcvuy.anii.org.uy/cv/"],
  // Fisiología's group contact, as the DCB asked (December 2026).
  ["\"rcalejo@gmail.com\"", "\"arodriguez@litoralnorte.udelar.edu.uy\""],
];

// How each name is published. People typed their own name; this adds the
// academic prefix the site already showed when they left it out, and fixes
// casing and accents. Anything not listed is published as typed.
const NAMES = {
  "Tec. Anna Lucia Feris": "Tec. Anna Lucía Feris",
  "Lucia Uruzula": "Lucía Uruzula",
  "Renata Luisa Bona": "Dra. Renata Luisa Bona",
  "Ivana Silva Fripp": "Dra. Ivana Silva Fripp",
  "Macarena Menoni": "Lic. Macarena Menoni",
  "Guzman Alvarez": "Dr. Guzmán Álvarez",
  "Gabriela Burgueño Rodríguez": "MSc. Gabriela Burgueño Rodríguez",
  "Dr. Fernando Lopez Tort": "Dr. Fernando López Tort",
  "B. C. Carla Palermo": "Bach. Carla Palermo",
  "Artur Bonezi": "Dr. Artur Bonezi",
  "Rafael Sauto": "MSc. Rafael Sauto",
  "Dr. en C. Víctor Miguel García Velásquez": "Dr. Víctor Miguel García Velásquez",
  "Gabriela da Rosa": "MSc. Gabriela da Rosa",
  "María José Benítez-Galeano, PhD": "Dra. María José Benítez-Galeano",
  "Daiana Mir": "Dra. Daiana Mir",
  "Agustina Añasco Podchibiakin": "MSc. Agustina Añasco Podchibiakin",
  "Dr. German Matias Traglia": "Dr. Germán Matías Traglia",
  "Paulina Boiani": "Bach. Paulina Boiani",
  "Dra. Ana Maria Soler": "Dra. Ana María Soler",
  "Rodrigo Alvez Decesari": "DCV Rodrigo Alvez Decesari",
  "José Manuel Venzal": "Dr. José Manuel Venzal",
  "Sabina Victoria Montero": "Dra. Sabina Victoria Montero",
  "Br. Ignacio Rodríguez de Ávila Soto": "Bach. Ignacio Rodríguez de Ávila Soto",
  "Mag. MV. Diego Almansa": "MSc. M.V. Diego Almansa",
  "Matías Victoria": "Dr. Matías Victoria",
  "Andrés Lizasoain": "Dr. Andrés Lizasoain",
  "Nélida Rodriguez Osorio": "Dra. Nélida Rodríguez Osorio",
  "Diego Queirolo": "Dr. Diego Queirolo",
  "PhD. Valentina Silva": "Dra. Valentina Silva",
  "CINTYA PERDOMO": "MSc. Cintya Perdomo",
  "Qca. Valeria Lucero": "Quím. Valeria Lucero",
  "Tec. Químico. Matías Suárez": "Tec. Quím. Matías Suárez",
  "BC Lucia Thomas": "Bach. Lucía Thomas",
  "Daniela Gabriela Mejias De Nobrega": "Dra. Daniela Mejías De Nobrega",
  "pablo alcoba": "Prof. Pablo Alcoba",
  "Alejo Rodriguez": "Dr. Alejo Rodríguez-Cattáneo",
  "Br. Mauro Méndez": "Bach. Mauro Méndez",
  "Br. Elis Villalba": "Bach. Elis Villalba",
  "Dr.Lucas Vignolo": "Dr. Lucas Vignolo",
  "PhD. Andres Di Paolo": "Dr. Andrés Di Paolo",
  "Br. Ana Gerez": "Bach. Ana Gerez",
  "Ing. Agr. (Dra) Maria Eugenia Lorenzo": "Dra. María Eugenia Lorenzo",
  "Iván González": "Dr. Iván González",
  "Rodney Colina": "Dr. Rodney Colina",
  // November 2026 export
  "PhD. MSc. Laura Lafon Hughes": "Dra. Laura Lafon-Hughes",
  "DMTV María Laura Félix": "DMTV. María Laura Félix",
  "Elsa Josefa Gonzalez Heit": "Elsa Josefa González Heit",
  "Lic. Gonzalo Lopez": "Lic. Gonzalo López",
  "Serrana Ambite": "MSc. Serrana Ambite",
  "Noelia Gobel": "Dra. Noelia Gobel",
  "Wiston Albieni": "Tec. Wiston Albieni",
  // December 2026 export
  "Sofia Acosta Nabune": "MSc. Sofia Acosta Nabune",
  "R. Daniel Peluffo": "Dr. R. Daniel Peluffo",
  "Emiliano de los Santos": "Tec. Cons. y Áreas Nat. Emiliano de los Santos",
};

// Positions whose wording the generic normalizer below can't fix.
const TITLES = {
  "Asistente Gdo 2,30 hs/sem": "Asistente (Gdo 2, 30 hs/sem)",
  "Grado 5, 40 horas semanales, DT": "Profesor Titular (Gdo 5, 40 hs/sem, DT)",
  "Gdo 2, 40hs/sem, DT": "Asistente (Gdo 2, 40 hs/sem, DT)",
  "Gdo 2, 40 hs/sem, DT": "Asistente (Gdo 2, 40 hs/sem, DT)",
  "Gdo 1, 22 hs/sem": "Ayudante (Gdo 1, 22 hs/sem)",
  "Gdo 1, 20 hs/sem": "Ayudante (Gdo 1, 20 hs/sem)",
  "Profesor Agregado 40 hrs/sem, DT": "Profesor Agregado (Gdo 4, 40 hs/sem, DT)",
  "Profesor Agregado, grado 4, 40 hrs. semanales, DT": "Profesor Agregado (Gdo 4, 40 hs/sem, DT)",
  "Profesor Adjunto, Gdo 3, 40 hs/sem, DT": "Profesor Adjunto (Gdo 3, 40 hs/sem, DT)",
  "Profesora Adjunta. Grado 3, 40 hs/semana.": "Profesora Adjunta (Gdo 3, 40 hs/sem)",
  "Profesor Adjunto, Grado 3, 40 horas semanales": "Profesor Adjunto (Gdo 3, 40 hs/sem)",
  "Profesora adjunta (Gr3, 40 hs/sem, DT)": "Profesora Adjunta (Gdo 3, 40 hs/sem, DT)",
  "Profesora Adjunta (Gdo 3, 40 hs/ DT)": "Profesora Adjunta (Gdo 3, 40 hs/sem, DT)",
  "Profesor Adjunto- G3, 40h, DT": "Profesor Adjunto (Gdo 3, 40 hs/sem, DT)",
  "Profesora Adjunta (Grado 3, con DT )": "Profesora Adjunta (Gdo 3, DT)",
  "Prof. Adj. (Gdo 3, 40 hs/sem)": "Profesor Adjunto (Gdo 3, 40 hs/sem)",
  "Profesor Agregado (Gdo. 4, 35 h/semanales, DT interumpida por cargo de Gobierno))":
    "Profesor Agregado (Gdo 4, 35 hs/sem, DT interrumpida por cargo de gobierno)",
  "Ingeniero en Electrónica R16, 40hs/sem": "Ingeniero en Electrónica (R16, 40 hs/sem)",
  "Gdo 2, 40 hs/sem, DT (DQL), G3-libre IIUS": "Asistente (Gdo 2, 40 hs/sem, DT, DQL); Gdo 3 libre, IIUS",
  "Cargo docente grado 2, 20 hs semanales": "Asistente (Gdo 2, 20 hs/sem)",
  "Técnica en instrumentación de laboratorio (R 12, 30 hs/sem) - Con ext. a 40 hs y dedicación compensada (Comisión Mantenimiento Plataforma de Investigación y P3)":
    "Técnica en instrumentación de laboratorio (R12, 30 hs/sem, con extensión a 40 hs y dedicación compensada)",
  "Ayudante (Gdo 1, 30/sem, Contratado)": "Ayudante contratado (Gdo 1, 30 hs/sem)",
  "Contratado (Gdo 1,15 hs/sem)": "Ayudante contratado (Gdo 1, 15 hs/sem)",
  "Asistente (G2, 24 hs/sem Contratado)": "Asistente contratado (Gdo 2, 24 hs/sem)",
  "Preparador de área biologíca (D7, 30 hs/sem)": "Preparador de área biológica (D7, 30 hs/sem)",
  "Estudiante de Doctorado con Beca ANII": "Becario ANII",
  "Estudiante de Doctorado beca CAP": "Becaria CAP",
  "Profesora Adjunta (Gdo 3, 40 hs/sem, DT) - SNI Iniciación": "Profesora Adjunta (Gdo 3, 40 hs/sem, DT), SNI Iniciación",
  // November 2026 export
  "Asistente, Gdo 2, 40 hs/sem": "Asistente (Gdo 2, 40 hs/sem)",
  "Asistente (G2 30hs/sem); Financiación CSIC": "Asistente (Gdo 2, 30 hs/sem), financiación CSIC",
  "G1 6 hs": "Ayudante (Gdo 1, 6 hs/sem)",
  "Ayudante, G1, 20h": "Ayudante (Gdo 1, 20 hs/sem)",
  "Becaria ANII, 30 horas": "Becaria ANII (30 hs/sem)",
  "Estudiante de doctorado. Beca CAP.": "Becaria CAP",
  "Becaria doctorado CAP": "Becaria CAP",
  "Estudiante de maestría (sin remuneración hasta el momento)": "",
  "Pasante de grado, sin cargo": "",
  "Profesora Adjunta simple en Anatomía e Histologia, Profesora Adjunta Simple en Biología Humana y Anatomofisiologia; y Jefe de Trabajos Prácticos Semiexclusiva en Histologia General y Biología Celular.":
    "Profesora Adjunta y Jefa de Trabajos Prácticos, Universidad Nacional de Misiones (Argentina)",
};

// Positions that mean "no paid position": the card then shows the thesis
// level instead, or keeps the site's previous wording.
const NO_POSITION = /^(sin cargo|estudiante "?sin cargo"?|estudiante sin remuneración)$/i;

function normalizeTitle(raw) {
  if (TITLES[raw]) return TITLES[raw];
  let t = raw
    .replace(/^Progfesor/, "Profesor")
    .replace(/^Profesir adjunto/, "Profesor Adjunto")
    .replace(/\b(?:Gdo\.?|Grado|grado|Gr|G)\s*(\d)\b/g, "Gdo $1")
    .replace(/(\d+)\s*(?:hs|hrs|Hs|h)\.?\s*\/\s*(?:sem|Sem|semana|s)\b/g, "$1 hs/sem")
    .replace(/Gdo (\d) (\d)/g, "Gdo $1, $2")
    .replace(/^(\S.*?)\s+(Gdo \d,.*)$/, (m, role, rest) => (m.includes("(") ? m : `${role} (${rest})`))
    .replace(/\s+\)/g, ")")
    .replace(/\.$/, "")
    .trim();
  const open = (t.match(/\(/g) ?? []).length;
  const close = (t.match(/\)/g) ?? []).length;
  if (open > close) t += ")";
  return t;
}

// Thesis program/advisor fixes (typos, a missing program).
const PROGRAMS = {
  "Pamela Gutiérrez Sena": "Doctorado en Ciencias Agrarias, EEMAC, Facultad de Agronomía",
  "pablo alcoba": "Licenciatura en Biología Humana, CENUR Litoral Norte",
  "Elsa Josefa Gonzalez Heit": "Maestría en Ciencias Biológicas, PEDECIBA Biología, Facultad de Ciencias",
  "MSc. Nadia Kacevas": "PEDECIBA Biología",
  "Noelia Gobel": "PEDECIBA",
  "Mathias Toledo": "PEDECIBA Biología, Facultad de Ciencias y CENUR Litoral Norte (Paysandú)",
};
const ADVISORS = {
  "Dr. R. Daniel Peluffo - Dra. Laura Lafón": "Dr. R. Daniel Peluffo, Dra. Laura Lafon-Hughes",
  "Dr. Danien. R Peluffo, Dra Maria.J. Zuluaga": "Dr. R. Daniel Peluffo, Dra. María José Zuluaga",
  "Mauricio Cabrera": "Dr. Mauricio Cabrera",
  "Dr. Artur Bonzi, Dra. Renata Bona": "Dr. Artur Bonezi, Dra. Renata Bona",
  "DMTV, PhD Teresa Armúa": "Dra. Teresa Armúa",
  "Tutora: Dra.Noelia Gobel , Cotutor: Dr. Iván Gonzalez Bergonzoni": "Dra. Noelia Gobel, Dr. Iván González Bergonzoni",
};
const cleanAdvisors = (s) =>
  (ADVISORS[s] ?? s)
    .replace(/\bDa Luz\b/g, "da Luz")
    .replace(/\bGaria\b/g, "García")
    .replace(/;\s*/g, ", ")
    .replace(/\bDra?\b(?!\.)/g, (m) => `${m}.`)
    .replace(/\s{2,}/g, " ")
    .replace(/\.$/, "")
    .trim();

const THESIS_LEVELS = {
  "Sí — tesis de grado": "grado",
  "Sí — maestría": "maestria",
  "Sí — doctorado": "doctorado",
  "Sí — estancia posdoctoral": "posdoctorado",
};
// An internship is not a thesis: it goes into the title ("Pasante, …"),
// which is how Integrantes files the person under students and interns.
const INTERNSHIP = "Sí — pasantía";

// Uploaded portrait for each person-form row (Drive names files
// "<original> - <uploader>", and some people uploaded for others).
const PHOTOS = {
  "Tec. Anna Lucia Feris": "AnnaLuciaFeris - Anna Feris.jpg",
  "Lucia Uruzula": "Lucia Uruzula - Lucia Uruzula.jpeg",
  "Pamela Gutiérrez Sena": "foto carnet Pame - Pamela Gutiérrez Sena.jpg",
  "Bioq. Ricardo Chacón": "RicardoChacon - Sebastian Chacon.jpeg",
  "Bach. Josefina Peralta": "cvuy - Josefina Peralta Fasana.jpg",
  "Renata Luisa Bona": "RenataBona - Renata Bona.jpeg",
  "Ivana Silva Fripp": "Ivana Silva - Ivana Silva.png",
  "Ing. Tec. Marcos Grilli": "MarcosGrilli - Marcos Grilli.jpg",
  "Dra. Natalia Ruetalo": "Natalia Ruetalo - Natalia Ruetalo.jpg",
  "Lic. Zoraima Artía Blanc": "WhatsApp Image 2024-10-14 at 15.18.05 - Zoraima Artía.jpeg",
  "Macarena Menoni": "Macarena Menoni - Macarena Menoni.jpg",
  "Guzman Alvarez": "DSC_0166 - Guzman Alvarez.JPG",
  "Gabriela Burgueño Rodríguez": "Gabriela Burgueño - Gabriela Burgueño.jpeg",
  "Dr. Fernando Lopez Tort": "Foto perfil 2026 - Fernando López.PNG",
  "MSc. Krislly R. Ramírez L.": "MSc. Krislly R. Ramírez L - Krislly Ramirez.jpg",
  "B. C. Carla Palermo": "CarlaPalermo - Carla Palermo.jpeg",
  "Rachel Ramos Granja": "Ramos Rachel - Rachel Ramos Granja.jpg",
  "Lic. Christian Schneider": "ChristianSchneider - Christian Schneider.png",
  "Artur Bonezi": "2.Bonezi_picture - Artur Bonezi.jpg",
  "Lic. Vanessa Yelós Tellagorry": "VanessaYelós - Vanessa Yelós Tellagorry.jpg",
  "Pierina Umpierre": "Pierina Umpierre - Ana Maria Soler.jpg",
  "Camila Suárez": "Camila Suarez - Ana Maria Soler.jpg",
  "Rafael Sauto": "RafaelSauto - Rafael Sauto Vinicio.jpeg",
  "Dr. en C. Víctor Miguel García Velásquez": "VictorMiguelGarcia - Victor Miguel Garcia Velasquez.jpeg",
  "Gabriela da Rosa": "IMG_20200606_150357 - Gabriela da Rosa.jpg",
  "Florencia Delfino": "F Delfino - Florencia Delfino.jpg",
  "MSc. Q.F. Adriana Gabrielli": "Adriana Gabrielli - Adriana Gabrielli.jpg",
  "María José Benítez-Galeano, PhD": "MajoBenítez - Majo Benitez Galeano.jpg",
  "Dr. Carlo M. Biancardi": "Carlo Biancardi DCB - Carlo Biancardi.jpg",
  "Daiana Mir": "DM - daiana mir.jpg",
  "Agustina Añasco Podchibiakin": "AgustinaAñasco - Agustina Añasco.jpg",
  "Dr. German Matias Traglia": "GermanTraglia - German Matias Traglia.jpeg",
  "Paulina Boiani": "MEITU_20250521_102608247 - Paulina Boiani.jpg",
  "Santiago P. Alvariza": "SantiagoP - Santiago Pintos.png",
  "MSc. Sebastian Rivera": "Foto Sebastian Rivera - Ana Maria Soler.jpeg",
  "Dra. Ileana Corvo": "Ileana Corvo - Ileana Corvo.jpeg",
  "Dra. Ana Maria Soler": "Foto ALAG Ana - Ana Maria Soler.jpg",
  "Rodrigo Alvez Decesari": "RodrigoAlvez - Rodrigo Alvez Decesari.png",
  "Dra. Leticia Maya Soto": "Leticia Maya - Leticia Maya.jpg",
  "José Manuel Venzal": "Fotos JM Venzal antrevista Radio La Regional. 23may2023 (4) - José M. Venzal.jpg",
  "MSc. Ana Gabriela Sánchez Reolon": "Ana G. Sánchez - Ana G. Sánchez.JPG",
  "Lic. Natalia Ibargoyen": "NataliaIbargoyen - Polo Biofisicoquimica.jpg",
  "Sabina Victoria Montero": "Sabina Victoria foto - Sabina.png",
  "Br. Ignacio Rodríguez de Ávila Soto": "IgnacioRodriguezdeAvila - Lucas Ignacio Rodríguez.jpeg",
  "Mag. MV. Diego Almansa": "DiegoAlmansa - Diego Alejandro Almansa Villa.jpg",
  "Dr. Julio da Luz": "Julio DCB - Julio J.jpg",
  "Matías Victoria": "WhatsApp Image 2026-04-20 at 14.20.28 - Matías Victoria Montero.jpeg",
  "Andrés Lizasoain": "alc - Andres Lizasoain Cuelho.jpg",
  "Dr. Richard Núñez Olivera": "Richard_Núñez_Olivera_(foto_perfil_DCB) - Richard Núñez Olivera.jpeg",
  "MSc. Oscar Irabuena": "oscar-irabuena - Oscar Irabuena.jpg",
  "Nélida Rodriguez Osorio": "IMG_9160_1 - Nelida Rodriguez Osorio.png",
  "Diego Queirolo": "DiegoQueirolo - Diego Queirolo.jpeg",
  "Dr. Pablo D. Dans": "PabloDans - Pablo Dans.jpg",
  "PhD. Valentina Silva": "ValentinaSilva - Valentina Silva.jpeg",
  "CINTYA PERDOMO": "WhatsApp Image 2026-09-14 at 10.04.08 - CINTYA PERDOMO.jpeg",
  "Dra. Macarena Eugui": "MacarenaEugui - Macarena Eugui.webp",
  "Lic. Mariana Chaves": "MarianaChaves - Mariana Chaves.jpg",
  "Qca. Valeria Lucero": "Foto Valeria Lucero - Valeria Lucero.jpeg",
  "Inés Telles": "Inés Telles - Inés Telles.png",
  "Dr. Mauricio Cabrera": "MauricioCabrera - Mauricio Cabrera.jpg",
  "Juan Diego Llona": "Juan Diego Llona - juan diego llona.jpeg",
  "Tec. Químico. Matías Suárez": "Matías Suárez. jpg - Matias Suarez.jpg",
  "Sebastián Fernández Barrios": "Sebastián Fernández - Sebastián Fernández.png",
  "Lic. Sylvia Cuchman": "SylviaCuchman - Sylvia Cuchman.jpg",
  "Daniela Gabriela Mejias De Nobrega": "foto cv Daniela M (1) - Daniela Mejias.jpg",
  "pablo alcoba": "Pablo Alcoba - pablo alcoba.jpg",
  "Dra. María José Zuluaga": "MJ Zuluaga - Maria Jose Zuluaga.jpg",
  "BC Lucia Thomas": "image - Lucía Thomas.jpg",
  "Alejo Rodriguez": "WhatsApp Image 2026-09-14 at 1.24.43 PM - Alejo Rodriguez.jpeg",
  "Dra. Noelia Zambra": "Captura de pantalla 2026-06-26 a las 6.29.05 p. m. - Noelia Zambra.png",
  "Santiago Cruces": "SantiagoCruces - Santiago Cruces Vallo.JPG",
  "Dra. María Hilda Avellanal": "MHAvellanal - Maria Hilda Avellanal Sanguinetti.jpg",
  "Ing. Agr. (Dra) Maria Eugenia Lorenzo": "Foto - Maria Eugenia Lorenzo.jpg",
  "Dr. Matías Castells": "MatiasCastells - Matías Castells.jpg",
  "Br. Mauro Méndez": "MauroMendez.jpng - Mauro Méndez.png",
  "Dra. Christine Lucas": "IMG_5956 - Christine Lucas.jpeg",
  "Br. Elis Villalba": "Elisvillalba - Elis Gastón Villalba.jpeg",
  "Iván González": "Ivan Gonzalez - Ivan Gonzalez Bergonzoni.jpeg",
  "Rodney Colina": "Foto Rodney Colina McGill 2026 - Rodney Colina.jpeg",
  "Dr.Lucas Vignolo": "IMG_20261007_214630121~2 - lucas vignolo.jpg",
  "Lic. Ana Carolina Souza Fin": "AnaSouza - Ana Carolina Souza Fin.jpg",
  "Celeste Guerrero": "cv6 - Celee Guerrero.jpeg",
  "PhD. Andres Di Paolo": "Di Paolo_Photo - Andrés Di Paolo.jpg",
  "Tec. Candelaria Banchero": "WhatsApp Image 2026-10-09 at 23.01.54 - María Banchero.jpeg",
  "Br. Ana Gerez": "AnaGerez - Ana Gerez.jpeg",
  "Dra. Lía M. Randall Carlevaro": "Lia Randall.jpg - Lía Randall.jpg",
  // November 2026 export
  "Luz Furco": "LuzFurco - Luz Furco.jpeg",
  "Lic. Denisse Mavis Sánchez": "DenisseMavisSanchez - Denisse Sanchez.jpg",
  "Sofía Almirón": "Imagen de WhatsApp 2024-03-06 a las 20.01.19_1e2da5f4 - Sofia Almirón.jpg",
  "DMTV María Laura Félix": "FOTO MARÍA LAURA LFÉLIX VECTORES - María Laura Félix.jpeg",
  "Lic. Paula Radesca Vener": "PaulaRadesca - Paula Radesca.jpg",
  "Elsa Josefa Gonzalez Heit": "IMG-20261023-WA0016 - Elsa Josefa Gonzalez Heit.jpg",
  "Lic. Gonzalo Lopez": "IMG_4522 - Gonzalo Lopez.jpeg",
  "Lic. Mateo Rodrigues": "Mateo Rodrigues - Mateo Rodrigues.jpg",
  "Lic. Paris Mage Teliz": "MageTeliz - Mage Teliz.png",
  "Lic. Manuel Urteaga": "ManuelUrteaga - Manuel Urteaga.jpeg",
  "MSc. Pilar Ojeda": "Pilar Ojeda - Pilar Ojeda.JPG",
  "MSc. Andrea Somma": "AndreaSomma - Andrea Somma.jpg",
  "Serrana Ambite": "Serrana Ambite - Christine Lucas.jpeg",
  "Noelia Gobel": "NoeliaGobel - Noelia Gobel.jpeg",
  "MSc. Nadia Kacevas": "NadiaKacevas - Nadia Kacevas.jpg",
  "Elías José Brum Vega": "IMG_2359 - Elias Brum.jpeg",
  "Mathias Toledo": "WhatsApp Image 2026-10-27 at 6.00.22 PM - Mathias Toledo.jpeg",
  "Wiston Albieni": "4 - Wiston Albieni.jpeg",
  "Dra. Franca Stábile": "FrancaStábile - Franca Stábile.jpeg",
  "PhD. MSc. Laura Lafon Hughes": "Clipboard - Laura Lafon-Hughes.tif",
  // December 2026: Ecología Fluvial's lead uploaded these for her group.
  "Sofia Acosta Nabune": "Sofia Acosta - Christine Lucas.jpg",
  "Emiliano de los Santos": "Emi - Christine Lucas.png",
};

// Portraits where the person is small in the frame (full-body or scenery
// shots), so the automatic crop misses the face. Square crop centred at
// (cx, cy), as fractions of the upright image, with side s as a fraction of
// its shorter dimension. Checked by eye against the originals.
const CROPS = {
  "Foto Rodney Colina McGill 2026 - Rodney Colina.jpeg": { cx: 0.39, cy: 0.53, s: 0.36 },
  "MajoBenítez - Majo Benitez Galeano.jpg": { cx: 0.7, cy: 0.55, s: 0.45 },
  "VictorMiguelGarcia - Victor Miguel Garcia Velasquez.jpeg": { cx: 0.34, cy: 0.32, s: 0.55 },
  "SylviaCuchman - Sylvia Cuchman.jpg": { cx: 0.48, cy: 0.24, s: 0.7 },
  "WhatsApp Image 2026-10-09 at 23.01.54 - María Banchero.jpeg": { cx: 0.5, cy: 0.35, s: 0.5 },
  "Leticia Maya - Leticia Maya.jpg": { cx: 0.48, cy: 0.55, s: 0.9 },
  "Mateo Rodrigues - Mateo Rodrigues.jpg": { cx: 0.53, cy: 0.28, s: 0.7 },
  "AndreaSomma - Andrea Somma.jpg": { cx: 0.4, cy: 0.3, s: 0.6 },
};

// Group cover image uploaded with the group form.
const COVERS = {
  fisiologia: "Captura de pantalla 2026-09-10 155417 - Alejo Rodriguez.png",
  histologia: "Caratula_Histologia_DCB - Andrés Di Paolo.tif",
  ecologiafluvial: "EcologiaFluvial_lancha - Christine Lucas.jpg",
  vyet: "resumen imagen - José M. ́Venzal.jpg",
  "inmunologia-biotecnologia": "Imagen LIB para página WEB - Natalia Ruetalo.png",
  rumiantes: "Imagen_portada_DCB - Richard Núñez Olivera.jpg",
  ugb: "Imagen_UGB - Nelida Rodriguez Osorio.png",
  virologiamolec: "Integrantes Lab Virología Cenur Litoral Norte Udelar Salto - Rodney Colina.jpeg",
  // December 2026 resubmissions: logo-like images, shown whole (see CONTAIN).
  bfq: "IMAGEN TIPO LOGO BFQ - Laura Lafon-Hughes.jpg",
  lgmh: "4a Logo LGMH Vectorizado - Ana Maria Soler.jpg",
  libiam: "LIBiAM - Carlo Biancardi.png",
  danslab: "MMBAI_cover_dcb - Pablo Dans.png",
  "moleculas-bioactivas": "Moléculas Bioactivas - Zoraima Artía.png",
  "ecologia-vertebrados": "WhatsApp Image 2026-09-21 at 15.25.57 - Diego Queirolo.jpeg",
};
// Covers that are logos or illustrations: fit whole inside the frame on their
// own background color instead of being cropped like a photo.
// `crop` keeps only the illustration's own panel (BFQ's has tinted side bands);
// the margins repeat the edge pixels so the padding is seamless.
const CONTAIN = {
  bfq: { crop: { left: 322, top: 0, width: 766, height: 768 } },
  lgmh: {},
};

// ---------------------------------------------------------------------------
// Group-form cleanup
// ---------------------------------------------------------------------------
const PLACEHOLDER = /^(x|n+|falta descripcion|.*\bCOMPLETAR\b.*)$/i;
const isReal = (s) => Boolean(s && s.trim() && !PLACEHOLDER.test(s.trim()));
const clean = (s) => s.replace(/​/g, "").replace(/\s+/g, " ").trim();

// Multi-line list answers: one item per line, minus bullets, numbering,
// section headers ("PASANTÍAS:") and empty lines.
function listItems(s) {
  if (!isReal(s)) return [];
  return s
    .split(/\n/)
    .map((l) => clean(l.replace(/^\s*(?:[●•·\-–]|\d+\))\s*/, "")))
    .filter((l) => l && !/^[A-ZÁÉÍÓÚÑ ]+:$/.test(l) && !PLACEHOLDER.test(l));
}

// Per-group fixes for answers whose shape doesn't fit one-item-per-line.
const LIST_FIXES = {
  virologiamolec: {
    "Cursos de grado": [
      "Biología Celular. Ciclo Biología-Bioquímica (anual)",
      "Microbiología. Facultad de Veterinaria (anual)",
      "Microbiología. EUTM (anual)",
    ],
  },
  rumiantes: {
    // The answer ends with a note naming the programs, not a course.
    "Cursos de grado": (items) => items.filter((i) => !i.startsWith("Cursos pertenecientes")),
  },
};

// Research-line descriptions given as a numbered list.
const LINE_BODY_FIXES = {
  "4.1 transición de epitelio a mesénquima en un modelo de cáncer colorrectal\n4.2 sinaptogénesis y neuritogénesis\n4.3 daño y reparación del ADN":
    "Transición de epitelio a mesénquima en un modelo de cáncer colorrectal; sinaptogénesis y neuritogénesis; daño y reparación del ADN.",
};

function cleanDoi(s) {
  return s
    .trim()
    .replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")
    .replace(/^doi:\s*/i, "")
    .replace(/\.?\s.*$/, ""); // DOIs have no spaces: drop a trailing ". eCollection 2021"
}

const institutions = (s) => {
  if (!isReal(s)) return undefined;
  if (/^solo dcb$/i.test(s.trim())) return ["DCB"];
  return s
    .split(";")
    .map((x) => clean(x).replace(/[.,]$/, ""))
    .filter(Boolean);
};

// Spanish text -> English, from what the site already has, so re-imported
// entries that didn't change keep their translation.
function translationIndex(groups) {
  const index = new Map();
  const add = (b) => b?.es && b.en && index.set(clean(b.es), b.en);
  for (const g of groups) {
    add(g.summary);
    add(g.researchLines?.intro);
    g.researchLines?.lines.forEach((l) => (add(l.title), add(l.body)));
    g.teaching?.forEach(add);
    g.outreach?.forEach(add);
  }
  return index;
}
const bilingual = (es, index) => ({ es, en: index.get(es) ?? "" });

const TEACHING_FIELDS = {
  "Cursos de grado": "grado",
  "Cursos de posgrado": "posgrado",
  "Otras instancias (pasantías, educación permanente)": "otras",
};
const OUTREACH_FIELDS = {
  "Medios y divulgación": "medios",
  "Trabajo con centros educativos": "educativo",
  "Comunidad y territorio": "comunidad",
  "Ferias, congresos y jornadas": "eventos",
  "Arte y ciencia": "arte",
};

function applyGroupForm(group, row, ctx) {
  const { index, citations, report } = ctx;
  const slug = group.slug;
  const fixes = LIST_FIXES[slug] ?? {};
  const items = (field) => {
    const fix = fixes[field];
    if (Array.isArray(fix)) return fix;
    const list = listItems(row[field]);
    return typeof fix === "function" ? fix(list) : list;
  };

  if (isReal(row["Correo electrónico de contacto del grupo"])) {
    group.email = row["Correo electrónico de contacto del grupo"].trim();
  }
  if (isReal(row.Sede)) group.campus = row.Sede;
  if (isReal(row["Sitio web propio del grupo"])) group.website = row["Sitio web propio del grupo"].trim();
  if (isReal(row["Resumen del grupo"])) group.summary = bilingual(clean(row["Resumen del grupo"]), index);

  // Research lines: a line counts when it has a real title; its description
  // may still be a placeholder, in which case it is published title-only.
  const lines = [];
  for (let i = 1; i <= 5; i++) {
    const title = row[`Línea ${i} — título`];
    if (!isReal(title)) continue;
    const rawBody = row[`Línea ${i} — descripción (1–2 oraciones)`] ?? "";
    const body = LINE_BODY_FIXES[rawBody] ?? (isReal(rawBody) ? clean(rawBody) : "");
    if (!body) report.push(`${slug}: línea "${clean(title)}" sin descripción`);
    const line = {
      title: bilingual(clean(title).replace(/\.$/, ""), index),
      body: bilingual(body, index),
    };
    const inst = institutions(row[`Línea ${i} — instituciones involucradas`]);
    if (inst) line.institutions = inst;
    lines.push(line);
  }
  const intro = row["Panorama general de la investigación del grupo"];
  if (isReal(intro) || lines.length) {
    group.researchLines = {
      intro: isReal(intro) ? bilingual(clean(intro), index) : group.researchLines?.intro ?? { es: "", en: "" },
      lines: lines.length ? lines : group.researchLines?.lines ?? [],
    };
  }

  const projects = [];
  for (let i = 1; i <= 5; i++) {
    const title = row[`Proyecto ${i} — título`];
    if (!isReal(title)) continue;
    const p = { title: clean(title) };
    const funder = row[`Proyecto ${i} — financiador o programa`];
    const period = row[`Proyecto ${i} — período`];
    const role = row[`Proyecto ${i} — rol del grupo`];
    if (isReal(funder)) p.funder = clean(funder);
    if (isReal(period)) p.period = clean(period);
    if (isReal(role)) p.role = clean(role);
    projects.push(p);
  }
  if (projects.length) group.currentProjects = projects;

  // Collaborators. People who filled the person form for this same group are
  // members, not collaborators (Fisiología listed its two students here).
  // Older roster entries the group now lists as collaborators are left as
  // the group chose.
  const own = ctx.respondents.get(slug) ?? [];
  const collaborators = [];
  for (let i = 1; i <= 8; i++) {
    const name = row[`Colaborador/a ${i} — nombre`];
    const inst = row[`Colaborador/a ${i} — institución`];
    if (!isReal(name) && !isReal(inst)) continue;
    const c = {};
    if (isReal(name)) c.name = clean(name.replace(/\/\s*$/, ""));
    // The surname must match too: "José Manuel Verdes y María Belén Varela"
    // shares two given names with member María José Zuluaga.
    const isOwn = (p) => samePerson(p.name, c.name) && personKey(c.name).includes(personKey(p.name).at(-1));
    if (c.name && own.some(isOwn)) {
      report.push(`${slug}: colaborador ${c.name} es integrante del grupo (omitido)`);
      continue;
    }
    c.institution = isReal(inst) ? clean(inst).replace(/[.,]$/, "") : "";
    const country = row[`Colaborador/a ${i} — país`];
    const topic = row[`Colaborador/a ${i} — tema de colaboración`];
    if (isReal(country)) c.country = clean(country).replace(/\.$/, "");
    if (isReal(topic)) c.topic = clean(topic).replace(/\.$/, "");
    collaborators.push(c);
  }
  if (collaborators.length) group.collaborators = collaborators;

  // Publications: the DOIs the group chose, then its DOI-less items.
  const dois = [];
  for (let i = 1; i <= 10; i++) {
    const raw = row[`DOI publicación ${i}`];
    if (!isReal(raw)) continue;
    const doi = cleanDoi(raw);
    if (dois.includes(doi)) {
      report.push(`${slug}: DOI repetido ${doi} (se publica una vez)`);
      continue;
    }
    dois.push(doi);
  }
  const noDoi = listItems(row["Publicaciones sin DOI (libros, capítulos, en prensa)"]);
  if (dois.length || noDoi.length) {
    group.publications = [
      ...dois.map((doi) => ({ doi, citation: citations.get(doi.toLowerCase()) ?? `doi:${doi}` })),
      ...noDoi.map((citation) => ({ citation })),
    ];
  }

  // Teaching and outreach: an answered level/kind replaces what the site had
  // for it; an unanswered one keeps the existing entries.
  const answered = (fields) => Object.keys(fields).filter((f) => items(f).length > 0);
  const teachingAnswered = answered(TEACHING_FIELDS);
  if (teachingAnswered.length) {
    const levels = new Set(teachingAnswered.map((f) => TEACHING_FIELDS[f]));
    group.teaching = [
      ...(group.teaching ?? []).filter((e) => !e.levels.some((l) => levels.has(l))),
      ...teachingAnswered.flatMap((f) =>
        items(f).map((es) => ({ ...bilingual(es, index), levels: [TEACHING_FIELDS[f]] }))
      ),
    ];
  }
  const outreachAnswered = answered(OUTREACH_FIELDS);
  if (outreachAnswered.length) {
    const kinds = new Set(outreachAnswered.map((f) => OUTREACH_FIELDS[f]));
    group.outreach = [
      ...(group.outreach ?? []).filter((e) => !e.kinds.some((k) => kinds.has(k))),
      ...outreachAnswered.flatMap((f) =>
        items(f).map((es) => ({ ...bilingual(es, index), kinds: [OUTREACH_FIELDS[f]] }))
      ),
    ];
  }

  group.image = `/images/groups/${slug}.jpg`;
}

// ---------------------------------------------------------------------------
// People
// ---------------------------------------------------------------------------
const PREFIX = /^((?:Prof\.|Dr\.|Dra\.|Lic\.|MSc\.|Mag\.|M\.V\.|Q\.F\.|Quím\.|BQ\.|Bach\.|Br\.|Tec\. Cons\. y Áreas Nat\.|Tec\.|Ing\.|Elec\.|DCV|DMTV\.|PhD\.|Lic \(candidate\)\.)\s*)+/;
const fold = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
function personKey(name) {
  return fold(name.replace(PREFIX, ""))
    .replace(/[^a-z ]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2);
}
const sameKey = (a, b) => a.length === b.length && a.every((w, i) => w === b[i]);
// Two names refer to the same person when they share at least two words
// (first name + a surname), which tolerates added second surnames.
const samePerson = (a, b) => {
  const ka = personKey(a);
  const kb = personKey(b);
  return ka.filter((w) => kb.includes(w)).length >= Math.min(2, ka.length, kb.length);
};
const photoSlug = (name) =>
  fold(name.replace(PREFIX, ""))
    .replace(/[^a-z]+/g, "-")
    .replace(/^-|-$/g, "");

function profileUrl(s) {
  const v = (s ?? "").trim();
  if (/^\d{4}-\d{4}-\d{4}-\d{3}[\dX]$/.test(v)) return `https://orcid.org/${v}`;
  return /^https?:\/\//.test(v) ? v : undefined;
}

function personFromRow(row, existing) {
  const typed = row["Nombre completo"].trim();
  const person = { name: NAMES[typed] ?? typed };

  const rawTitle = row["Cargo y dedicación"] ?? "";
  const thesisLevel = THESIS_LEVELS[row["¿Está cursando una tesis o estancia posdoctoral?"]];
  const internship = row["¿Está cursando una tesis o estancia posdoctoral?"] === INTERNSHIP;
  if (rawTitle && !NO_POSITION.test(rawTitle)) person.title = normalizeTitle(rawTitle);
  else if (!thesisLevel && !internship && existing?.title) person.title = existing.title;
  else person.title = "";
  if (internship) {
    const program = clean(row["Programa de posgrado e institución"] ?? "");
    const advisors = cleanAdvisors(row["Orientador/es"] ?? "");
    person.title = [person.title, `Pasante${program ? `, ${program}` : ""}`].filter(Boolean).join("; ");
    if (advisors) person.title += ` (orientación: ${advisors})`;
  }

  const photoFile = PHOTOS[typed];
  person.photo = photoFile
    ? existing?.photo?.endsWith(".jpg")
      ? existing.photo
      : `/images/people/${photoSlug(person.name)}.jpg`
    : existing?.photo ?? null;

  if (thesisLevel) {
    const thesis = { level: thesisLevel };
    const program = (PROGRAMS[typed] ?? clean(row["Programa de posgrado e institución"] ?? ""))
      .replace(/^PostDoc - /, "")
      .replace(/\s*\/\s*/g, " / ")
      .replace(/\.$/, "");
    const advisors = cleanAdvisors(row["Orientador/es"] ?? "");
    if (program) thesis.program = program;
    if (advisors) thesis.advisors = advisors;
    person.thesis = thesis;
  }

  const links = {};
  const cvuy = (row["Copiar el link al CVuy:"] ?? "").trim();
  if (/anii\.org\.uy/.test(cvuy)) links.cvuy = cvuy;
  const profile = profileUrl(
    row["Copiar el link a Scholar Google, Scopus, OrcID o ResearchGate (elegir el que mejor se ajuste a su perfil):"]
  );
  if (profile) links.profile = profile;
  if (Object.keys(links).length) person.links = links;

  return { person, photoFile };
}

// Replace a roster entry in place, keeping key order stable in the JSON.
function updatePerson(target, person) {
  for (const k of Object.keys(target)) delete target[k];
  Object.assign(target, person);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const groupRows = readSheet(sheetPath("DCB — Información"));
  const personRows = readSheet(sheetPath("DCB — Ficha"));
  const report = [];

  const groups = {};
  for (const f of fs.readdirSync(GROUPS_DIR).filter((f) => f.endsWith(".json"))) {
    const g = JSON.parse(fs.readFileSync(path.join(GROUPS_DIR, f), "utf8"));
    groups[g.slug] = g;
  }
  const index = translationIndex(Object.values(groups));
  const citations = new Map();
  for (const g of Object.values(groups)) {
    for (const p of g.publications ?? []) if (p.doi) citations.set(p.doi.toLowerCase(), p.citation);
  }

  for (const [slug, def] of Object.entries(NEW_GROUPS)) {
    if (groups[slug]) continue;
    // Undefined keys reserve their position, so a new group's JSON has the
    // same field order as the existing ones once the forms fill them in.
    groups[slug] = {
      slug,
      name: def.name,
      campus: "",
      email: null,
      summary: { es: "", en: "" },
      researchLines: undefined,
      currentProjects: undefined,
      lead: undefined,
      members: [],
      ...(def.pending ? { pending: true } : {}),
    };
  }
  const asociados = { members: [] };

  for (const [slug, names] of Object.entries(DEPARTED)) {
    const g = groups[slug];
    const gone = (p) => p && names.some((n) => samePerson(p.name, n));
    if (gone(g.lead)) {
      report.push(`${slug}: baja del responsable ${g.lead.name}`);
      delete g.lead;
    }
    for (const p of g.members.filter(gone)) report.push(`${slug}: baja de ${p.name}`);
    g.members = g.members.filter((p) => !gone(p));
  }

  // People first, so a group's own members are known when collaborators
  // are filtered.
  const photoJobs = [];
  const seen = new Set();
  const respondents = new Map();
  for (const row of personRows) {
    const typed = row["Nombre completo"].trim();
    const slug = GROUP_OVERRIDES[typed] ?? GROUP_SLUGS[row.Grupo];
    if (!slug) throw new Error(`Unknown group "${row.Grupo}"`);
    const rowKey = `${slug}|${typed}`;
    if (DUPLICATE_ROWS.has(rowKey)) continue;
    if (RESUBMITTED.has(rowKey) && row !== personRows.findLast((r) => `${GROUP_OVERRIDES[r["Nombre completo"].trim()] ?? GROUP_SLUGS[r.Grupo]}|${r["Nombre completo"].trim()}` === rowKey)) continue;
    if (seen.has(rowKey)) throw new Error(`Duplicate row ${rowKey}`);
    seen.add(rowKey);

    if (slug === "asociados") {
      const { person, photoFile } = personFromRow(row, null);
      asociados.members.push(person);
      if (photoFile) photoJobs.push({ src: censoFile("FotosIndividuales", photoFile), out: person.photo });
      continue;
    }

    const group = groups[slug];
    const roster = [group.lead, group.coLead, ...group.members].filter(Boolean);
    const matchName = MATCH_OVERRIDES[rowKey];
    // The override only matters until the first import renames the entry.
    const existing =
      (matchName && roster.find((p) => p.name === matchName)) ||
      roster.find((p) => samePerson(p.name, typed) || samePerson(p.name, NAMES[typed] ?? typed));
    const { person, photoFile } = personFromRow(row, existing);
    respondents.set(slug, [...(respondents.get(slug) ?? []), person]);
    if (photoFile) photoJobs.push({ src: censoFile("FotosIndividuales", photoFile), out: person.photo });
    else report.push(`${slug}: ${person.name} sin foto en FotosIndividuales/`);

    if (existing) {
      updatePerson(existing, person);
    } else if (NEW_GROUPS[slug]?.lead === typed) {
      group.lead = person;
    } else {
      group.members.push(person);
      report.push(`${slug}: nuevo integrante ${person.name}`);
    }
  }

  const answeredGroups = new Set();
  for (const row of groupRows) {
    const slug = GROUP_SLUGS[row["Grupo de investigación"]];
    if (!slug || slug === "asociados") throw new Error(`Unknown group "${row["Grupo de investigación"]}"`);
    answeredGroups.add(slug);
    applyGroupForm(groups[slug], row, { index, citations, report, respondents });
    if (COVERS[slug]) {
      groups[slug].image ??= `/images/groups/${slug}.jpg`;
      photoJobs.push({ src: censoFile("CaratulaWeb", COVERS[slug]), out: groups[slug].image, cover: true, contain: CONTAIN[slug] });
    }
  }
  for (const g of Object.values(groups)) applyAmendments(g, { citations, report });

  // Groups that didn't send the group form keep their old Wix cover.
  for (const g of Object.values(groups)) {
    if (!g.image && fs.existsSync(path.join(COVERS_OUT, `${g.slug}.jpg`))) g.image = `/images/groups/${g.slug}.jpg`;
  }

  // ---- report ----
  for (const slug of Object.keys(groups).filter((s) => !answeredGroups.has(s))) {
    report.push(`${slug}: no envió el formulario de grupo`);
  }
  for (const g of Object.values(groups)) {
    // By person, not exact name: an amendment may have renamed a respondent.
    const answered = [...(respondents.get(g.slug) ?? []).map((p) => p.name), ...(ACCEPTED_WITHOUT_FORM[g.slug] ?? [])];
    for (const p of [g.lead, g.coLead, ...g.members]) {
      if (p && !answered.some((n) => samePerson(n, p.name))) report.push(`${g.slug}: ${p.name} sin ficha de integrante`);
    }
  }
  const words = (s) => (s ?? "").split(/\s+/).filter(Boolean).length;
  for (const g of Object.values(groups)) {
    if (words(g.summary?.es) > 50) report.push(`${g.slug}: resumen de ${words(g.summary.es)} palabras (tope 50)`);
    if (words(g.researchLines?.intro.es) > 100) {
      report.push(`${g.slug}: panorama de ${words(g.researchLines.intro.es)} palabras (tope 100)`);
    }
  }
  const usedPhotos = new Set(photoJobs.map((j) => j.src));
  // Photos come from the newest export that has the folder.
  const photoDir = SOURCES.map((s) => path.join(s, "FotosIndividuales")).find((d) => fs.existsSync(d));
  for (const f of photoDir ? fs.readdirSync(photoDir) : []) {
    if (!usedPhotos.has(path.join(photoDir, f))) report.push(`foto sin usar: ${f}`);
  }
  console.log(report.map((l) => `  - ${l}`).join("\n"));

  if (DRY_RUN) return;

  for (const [slug, g] of Object.entries(groups)) {
    let json = JSON.stringify(g);
    for (const [from, to] of TEXT_FIXES) json = json.split(from).join(to);
    groups[slug] = JSON.parse(json);
  }

  for (const g of Object.values(groups)) {
    fs.writeFileSync(path.join(GROUPS_DIR, `${g.slug}.json`), JSON.stringify(g, null, 2) + "\n");
  }
  fs.writeFileSync(ASOCIADOS_FILE, JSON.stringify(asociados, null, 2) + "\n");

  const sharp = require("sharp");
  for (const j of photoJobs) {
    const out = path.join(ROOT, "public", j.out);
    if (j.contain) {
      // The page shows covers at 16:9 inside a 4:3 file: fit the image in the
      // 16:9 band so nothing of it is cut, then pad to 4:3.
      let img = sharp(j.src).rotate();
      if (j.contain.crop) img = sharp(await img.extract(j.contain.crop).toBuffer());
      const fitted = await img.resize(1200, 675, { fit: "inside" }).toBuffer({ resolveWithObject: true });
      const { width, height } = fitted.info;
      const side = (1200 - width) / 2, band = (900 - height) / 2;
      await sharp(fitted.data)
        .extend({ left: Math.floor(side), right: Math.ceil(side), top: Math.floor(band), bottom: Math.ceil(band), extendWith: "copy" })
        .jpeg({ quality: 85 }).toFile(out);
      continue;
    }
    if (j.cover) {
      await sharp(j.src).rotate().resize(1200, 900, { fit: "cover", position: sharp.strategy.attention }).jpeg({ quality: 82 }).toFile(out);
      continue;
    }
    // Rotate first so a manual crop is measured on the upright image.
    const upright = await sharp(j.src).rotate().toBuffer({ resolveWithObject: true });
    let img = sharp(upright.data);
    const crop = CROPS[path.basename(j.src).normalize("NFC")];
    if (crop) {
      const { width, height } = upright.info;
      const side = Math.round(crop.s * Math.min(width, height));
      const left = Math.max(0, Math.min(width - side, Math.round(crop.cx * width - side / 2)));
      const top = Math.max(0, Math.min(height - side, Math.round(crop.cy * height - side / 2)));
      img = img.extract({ left, top, width: side, height: side });
    }
    await img.resize(400, 400, { fit: "cover", position: sharp.strategy.attention }).jpeg({ quality: 82 }).toFile(out);
  }
  console.log(`\n${Object.keys(groups).length} grupos, ${asociados.members.length} asociados, ${photoJobs.length} imágenes`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
