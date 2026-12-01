// Where is the person in the room? Pose models give a hip-centred 3D skeleton (metres, camera axes)
// and 2D image points, but not the skeleton's position relative to the camera. Idea from
// ganeshsar/UnityPythonMediaPipeBodyPose (cv2.solvePnP with pseudo intrinsics); here the skeleton
// is already in camera axes, so only the translation T is unknown and the problem is linear:
//   u = f (X + Tx) / (Z + Tz) + cx   ->   f·Tx - (u - cx)·Tz = (u - cx)·Z - f·X   (same for v)
// Least squares over the confidently seen joints. f from an assumed 65° horizontal field of view
// (typical webcam; same assumption as open-body-tracker). Returns T = hip centre in camera space
// (x right, y down, z away, metres) or null.
const JOINTS = [0, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28];

export function solveRoot(world, image, width, height, fovDeg = 65) {
  if (!world || !image || !width || !height) return null;
  const f = width / 2 / Math.tan((fovDeg * Math.PI) / 360), cx = width / 2, cy = height / 2;
  // Normal equations for A·T = b, 3 unknowns.
  const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], r = [0, 0, 0];
  let n = 0;
  const addRow = (a, bv, w) => { for (let i = 0; i < 3; i++) { r[i] += w * a[i] * bv; for (let j = 0; j < 3; j++) M[i][j] += w * a[i] * a[j]; } };
  for (const j of JOINTS) {
    const P = world[j], q = image[j];
    const w = Math.min(P.visibility ?? 1, q.visibility ?? 1);
    if (!(w > 0.5) || q.x < 0 || q.x > 1 || q.y < 0 || q.y > 1) continue;
    const du = q.x * width - cx, dv = q.y * height - cy;
    addRow([f, 0, -du], du * P.z - f * P.x, w);
    addRow([0, f, -dv], dv * P.z - f * P.y, w);
    n++;
  }
  if (n < 5) return null;
  // Solve the 3x3 system (Cramer's rule is fine at this size).
  const det = (m) => m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1]) - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0]) + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  const D = det(M);
  if (Math.abs(D) < 1e-9) return null;
  const T = [0, 1, 2].map((k) => det(M.map((row, i) => row.map((v, c) => (c === k ? r[i] : v)))) / D);
  return T[2] > 0.3 && T[2] < 15 ? T : null; // sanity: between 30 cm and 15 m in front of the camera
}
