/// Catalog interpretation is shared by the map, sensor rail and driving stage.
/// Selection functions consume catalog facts and never open channels or send commands.

function compareSourceIds(a, b) {
  return String(a.id).localeCompare(String(b.id), "en");
}

function unavailable(source) {
  return source.status === "unavailable" || source.status === "unsupported";
}

function selectMapLayers(sources, preferences = {}) {
  const mapPose = "robonix/service/map/pose";
  const mapGrid = "robonix/service/map/occupancy_grid";
  const chassisOdom = new Set(["robonix/primitive/chassis/odom", "robonix/primitive/quadruped/odom"]);
  const candidates = {
    pose: sources.filter(s => s.kind === "odometry" || (s.kind === "pose" && s.contract_id === mapPose)),
    scan2d: sources.filter(s => s.kind === "scan2d"),
    pointcloud: sources.filter(s => s.kind === "pointcloud"),
    occupancy_grid: sources.filter(s => s.kind === "occupancy_grid"),
  };
  function rank(source) {
    if (source.contract_id === mapPose || source.contract_id === mapGrid) return 2;
    return chassisOdom.has(source.contract_id) ? 1 : 0;
  }
  const chosen = {};
  for (const [layer, items] of Object.entries(candidates)) {
    items.sort((a, b) => Number(unavailable(a)) - Number(unavailable(b))
      || rank(b) - rank(a) || compareSourceIds(a, b));
    chosen[layer] = items.find(s => s.id === preferences[layer] && !unavailable(s)) || items[0] || null;
  }
  return { candidates, chosen };
}

function controllerHasLimits(entry) {
  return entry.control_mode === "move"
    ? [entry.steps?.forward_m, entry.steps?.rotate_deg].every(value => Number.isFinite(value) && value > 0)
    : [entry.limits?.linear_x_max_mps, entry.limits?.angular_z_max_rad_s]
        .every(value => Number.isFinite(value) && value > 0)
      && Number.isFinite(entry.limits?.linear_y_max_mps) && entry.limits.linear_y_max_mps >= 0;
}

function selectControllers(catalog, preferredId, armed) {
  const entries = catalog.discovery_ok ? catalog.controllers || [] : [];
  const enabled = entries.filter(entry => {
    const suffix = entry.control_mode === "move" ? "/move" : "/command";
    return entry.status === "ready" && controllerHasLimits(entry)
      && (entry.control_mode !== "move" || typeof catalog.deployment_id === "string" && catalog.deployment_id.length > 0)
      && entry.command_path === "/api/v1/controllers/" + encodeURIComponent(entry.id) + suffix;
  }).sort((a, b) => Number(a.control_mode === "move") - Number(b.control_mode === "move") || compareSourceIds(a, b));
  const armedMatch = armed && enabled.find(entry => entry.id === armed.id
    && entry.control_target === armed.control_target && entry.registration_id === armed.registration_id && entry.command_path === armed.command_path);
  const controller = armedMatch || enabled.find(entry => entry.id === preferredId) || enabled[0] || null;
  return { enabled, controller, locked: entries.filter(entry => !enabled.includes(entry)), lostArmed: Boolean(armed && !armedMatch) };
}

function controlIsCameraSource(source) {
  return source?.kind === "rgb" || source?.kind === "depth";
}

function controlIsLidarSource(source) {
  return source?.kind === "scan2d" || source?.kind === "pointcloud";
}

function controlIsGnssSource(source) {
  if (!source) return false;
  const kind = String(source.kind || "").toLowerCase();
  if (kind === "gnss" || kind === "navsat") return true;
  if (source.render_kind || kind !== "fields") return false;
  if (source.message_type === "sensor_msgs/msg/NavSatFix") return true;
  if (kind === "fields" && Array.isArray(source.message_fields)) {
    const names = new Set(source.message_fields.map((field) => String(field?.name || "").toLowerCase()));
    if ((names.has("latitude") && names.has("longitude")) || (names.has("lat") && names.has("lon"))) {
      return true;
    }
  }
  return false;
}

function controlSensorCategory(source) {
  if (controlIsCameraSource(source)) return "camera";
  if (controlIsLidarSource(source)) return "lidar";
  if (controlIsGnssSource(source)) return "gnss";
  if (["odometry", "imu"].includes(source?.kind) || source?.render_kind) return "data";
  return null;
}

function controlClassifySources(sources, mainSourceId = null) {
  const list = Array.isArray(sources) ? sources : [];
  const cameras = list.filter(controlIsCameraSource);
  const lidars = list.filter(controlIsLidarSource);
  const gnss = list.filter((entry) => !controlIsCameraSource(entry) && !controlIsLidarSource(entry) && controlIsGnssSource(entry));
  const defaultCamera = [...cameras].sort((a, b) =>
    Number(unavailable(a)) - Number(unavailable(b))
    || Number(b.status === "ready") - Number(a.status === "ready")
    || Number(b.kind === "rgb") - Number(a.kind === "rgb")
    || compareSourceIds(a, b))[0] || null;
  const data = list.filter((entry) => controlSensorCategory(entry) === "data");
  const allSupported = [...cameras, ...lidars, ...gnss, ...data];
  const preferred = allSupported.find((entry) => entry.id === mainSourceId);
  const mainSource = preferred && !unavailable(preferred) ? preferred : defaultCamera || preferred || null;
  const auxiliary = allSupported.filter((entry) => !mainSource || entry.id !== mainSource.id);
  return { defaultCamera, mainSource, cameras, lidars, gnss, auxiliary, allSupported };
}

function perceptionRole(item) {
  const contract = item.contract_id || "";
  if (item.kind === "query") {
    if (item.snapshot_path && contract.endsWith("/camera/depth_snapshot")) return "snapshot-depth";
    if (item.snapshot_path && contract.endsWith("/camera/snapshot")) return "snapshot";
    return "query";
  }
  if (item.render_kind) return item.kind;
  if (item.kind === "fields") {
    if (contract.endsWith("/gripper/state")) return "gripper";
    if (/\/hand\/state_(joint|finger)$/.test(contract)) return "hand";
  }
  if (controlIsGnssSource(item)) return "gnss";
  return item.kind;
}

function selectStatusSources(sources) {
  const sorted = [...sources].sort((a, b) => Number(unavailable(a)) - Number(unavailable(b)) || compareSourceIds(a, b));
  const grippers = sorted.filter(s => perceptionRole(s) === "gripper");
  const imus = sorted.filter(s => s.kind === "imu");
  return {
    chassis: sorted.find(s => s.kind === "odometry") || sorted.find(s => s.contract_id === "robonix/service/map/pose"),
    limbs: sorted.filter(s => ["joints", "hand"].includes(perceptionRole(s))),
    gripper: grippers[0],
    grippers,
    imu: imus[0],
    imus,
  };
}
