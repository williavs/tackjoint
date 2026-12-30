declare module 'occt-import-js' {
  type StepMesh = {
    brep_faces?: { first: number; last: number; color: [number, number, number] | null }[];
    name?: string;
    color?: [number, number, number];
    attributes: {
      position: { array: number[] | Float32Array };
      normal?: { array: number[] | Float32Array };
    };
    index: { array: number[] | Uint32Array };
  };
  const occt: (o?: { locateFile: () => string }) => Promise<{
    ReadStepFile(data: Uint8Array, params: null): { success: boolean; meshes: StepMesh[] };
  }>;
  export default occt;
}
