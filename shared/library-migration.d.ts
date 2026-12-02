export interface ImportDefinition { featureName:string; title:string; objective:string; preconditions:string[]; expectedResults:string[]; dependencies:string[]; priority:string; sourceReference:string; }
export interface ImportCase {legacyId:string;definition:ImportDefinition;unresolvedDependencies:string[];importable:boolean;issues:string[];previousState:{status:string|null;readiness:string|null;version:number|null;definitionHash:string|null};}
export interface ImportPreview {schemaVersion:number;sourceAppId:string;sourceDigest:string;cases:ImportCase[];summary:{total:number;importable:number;blocked:number;dependencyMapping:number};notices:string[];}
export function prepareLegacyLibrary(library:unknown,options:{sourceAppId:string;sourceDigest:string}):ImportPreview;
