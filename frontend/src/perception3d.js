/// Rotatable 3D map for the Perception page: costmap floor, lidar points,
/// robot pose with trail, and scene objects and regions. Data arrives already
/// decoded (ROS map frame, metres); this module only draws it.
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";

const BACKGROUND = 0x07080c;
const BACKGROUND_LIGHT = 0xf1f4f9;
const MAX_POINTS = 400000;
const TRAIL_LIMIT = 3000;
const DEFAULT_OFFSET = new THREE.Vector3(-0.45, 1.15, -0.55).normalize().multiplyScalar(22);
const HEIGHT_STOPS = [
  [new THREE.Color(0x60a5fa), 0], [new THREE.Color(0x22d3ee), 0.3],
  [new THREE.Color(0xa3e635), 0.55], [new THREE.Color(0xfbbf24), 0.8],
  [new THREE.Color(0xfb7185), 1],
];
const HEIGHT_STOPS_LIGHT = [
  [new THREE.Color(0x2563eb), 0], [new THREE.Color(0x0891b2), 0.3],
  [new THREE.Color(0x16a34a), 0.55], [new THREE.Color(0xd97706), 0.8],
  [new THREE.Color(0xe11d48), 1],
];
const SCAN_COLOR = new THREE.Color(0x5eead4);
const SCAN_COLOR_LIGHT = new THREE.Color(0x0d9488);
const POSE_COLOR = 0xaa7bec;
const POSE_COLOR_LIGHT = 0x7c3aed;
const OBJECT_COLOR = 0xfbbf24;
const OBJECT_COLOR_LIGHT = 0xd97706;
const REGION_COLOR = 0x818cf8;
const REGION_COLOR_LIGHT = 0x4f46e5;
const LABEL_FONT = '600 28px "DM Sans", "Noto Sans CJK SC", ui-sans-serif, system-ui, -apple-system, sans-serif';

function isLightTheme() {
  return Boolean(
    window.RobonixTheme?.isLight?.() ||
      document.documentElement?.getAttribute("data-theme") === "light",
  );
}

/// ROS is x forward, y left, z up; the scene is y up, so z = -ros.y.
const toScene = (x, y, z = 0) => new THREE.Vector3(x, z, -y);

function heightColor(ratio, target, light = isLightTheme()) {
  const stops = light ? HEIGHT_STOPS_LIGHT : HEIGHT_STOPS;
  const clamped = Math.min(1, Math.max(0, ratio));
  for (let index = 0; index < stops.length - 1; index += 1) {
    const [left, leftAt] = stops[index];
    const [right, rightAt] = stops[index + 1];
    if (clamped <= rightAt) {
      return target.copy(left).lerp(right, rightAt === leftAt ? 0 : (clamped - leftAt) / (rightAt - leftAt));
    }
  }
  return target.copy(stops[stops.length - 1][0]);
}

function makeLabel(text, color) {
  const light = isLightTheme();
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d");
  context.font = LABEL_FONT;
  const width = Math.ceil(context.measureText(text).width) + 34;
  const height = 46;
  canvas.width = width;
  canvas.height = height;
  context.font = LABEL_FONT;
  context.textBaseline = "middle";
  context.fillStyle = light ? "rgba(255, 255, 255, 0.92)" : "rgba(10, 14, 22, 0.68)";
  context.strokeStyle = light ? "rgba(15, 23, 42, 0.16)" : "rgba(255, 255, 255, 0.12)";
  context.lineWidth = 2;
  context.beginPath();
  context.roundRect(1, 1, width - 2, height - 2, 10);
  context.fill();
  context.stroke();
  context.fillStyle = color;
  context.fillText(text, 17, height / 2 + 1);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: texture, transparent: true, depthTest: false, depthWrite: false,
  }));
  sprite.renderOrder = 10;
  sprite.userData.aspect = width / height;
  return sprite;
}

function disposeObject(object) {
  object.traverse((node) => {
    node.geometry?.dispose();
    for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      material?.map?.dispose();
      material?.dispose();
    }
  });
}

class MapScene {
  constructor(container) {
    this.container = container;
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(BACKGROUND);
    this.scene.fog = new THREE.Fog(BACKGROUND, 34, 120);
    this.camera = new THREE.PerspectiveCamera(45, 1, 0.1, 400);
    this.renderer = new THREE.WebGLRenderer({ antialias: false, powerPreference: "high-performance" });
    this.fullRatio = Math.min(window.devicePixelRatio || 1, 2);
    this.renderer.setPixelRatio(this.fullRatio);
    this.interacting = false;
    this.previousFrame = 0;
    this.frameAverage = 16.7;
    container.appendChild(this.renderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.addEventListener("start", () => {
      clearTimeout(this.restoreTimer);
      this.interacting = true;
      const ratio = Math.min(this.fullRatio, this.dragRatio ?? 1);
      if (this.renderer.getPixelRatio() !== ratio) this.renderer.setPixelRatio(ratio);
      this.previousFrame = 0;
      this.frameAverage = 16.7;
    });
    this.controls.addEventListener("end", () => {
      this.interacting = false;
      this.restoreTimer = setTimeout(() => {
        if (this.renderer.getPixelRatio() !== this.fullRatio) {
          this.renderer.setPixelRatio(this.fullRatio);
          this.requestRender();
        }
      }, 200);
    });
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.09;
    this.controls.minDistance = 2;
    this.controls.maxDistance = 140;
    this.controls.maxPolarAngle = Math.PI * 0.495;
    this.controls.addEventListener("change", () => this.requestRender());

    this.layers = {};
    this.labels = [];
    this.lastGrid = null;
    this.lastSceneData = null;
    this.lastPointPositions = null;
    this.lastScanPositions = null;
    this.home = new THREE.Vector3();
    this.follow = true;
    this.viewMode = "3d";
    this.saved3dOffset = DEFAULT_OFFSET.clone();
    this.hasPose = false;
    this.trailPoints = [];
    this.frame = 0;
    this.disposed = false;

    this.buildGridLayer();
    this.buildPointsLayer();
    this.buildPoseLayer();
    this.layers.scene = new THREE.Group();
    this.scene.add(this.layers.scene);

    this.applyTheme();
    this.onThemeChange = () => this.applyTheme();
    window.addEventListener("robonix:theme", this.onThemeChange);

    this.camera.position.copy(this.home).add(DEFAULT_OFFSET);
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
  }

  applyTheme() {
    if (this.disposed) return;
    const light = isLightTheme();
    const bgHex = light ? BACKGROUND_LIGHT : BACKGROUND;
    this.scene.background = new THREE.Color(bgHex);
    this.scene.fog = new THREE.Fog(bgHex, light ? 38 : 34, light ? 130 : 120);

    if (this.layers.grid) {
      if (this.floorGrid) {
        this.layers.grid.remove(this.floorGrid);
        this.floorGrid.geometry?.dispose?.();
        if (Array.isArray(this.floorGrid.material)) this.floorGrid.material.forEach((m) => m.dispose());
        else this.floorGrid.material?.dispose?.();
      }
      this.floorGrid = new THREE.GridHelper(
        160,
        160,
        light ? 0xc3ccdb : 0x222737,
        light ? 0xdce2ec : 0x161923,
      );
      this.floorGrid.material.transparent = true;
      this.floorGrid.material.opacity = light ? 0.78 : 0.55;
      this.layers.grid.add(this.floorGrid);
      if (this.originRing?.material) {
        this.originRing.material.color.setHex(light ? 0x475569 : 0x64748b);
      }
    }

    const poseHex = light ? POSE_COLOR_LIGHT : POSE_COLOR;
    for (const part of this.poseColoredMaterials || []) {
      part.color.setHex(poseHex);
    }

    if (this.lastPointPositions) this.setPoints(this.lastPointPositions);
    if (this.lastScanPositions) this.setScan(this.lastScanPositions);
    if (this.lastGrid) this.setGrid(this.lastGrid);
    if (this.lastSceneData) this.setScene(this.lastSceneData);
    this.requestRender();
  }

  buildGridLayer() {
    const layer = new THREE.Group();
    this.floorGrid = null;
    // The ring marks the map origin so "follow off" still has a reference.
    this.originRing = new THREE.Mesh(
      new THREE.RingGeometry(0.42, 0.5, 48),
      new THREE.MeshBasicMaterial({ color: 0x64748b, transparent: true, opacity: 0.7, side: THREE.DoubleSide }),
    );
    this.originRing.rotation.x = -Math.PI / 2;
    this.originRing.position.y = 0.002;
    layer.add(this.originRing);
    this.gridMesh = null;
    this.layers.grid = layer;
    this.scene.add(layer);
  }

  pointGeometry(capacity) {
    const geometry = new THREE.BufferGeometry();
    for (const name of ["position", "color"]) {
      const attribute = new THREE.BufferAttribute(new Float32Array(capacity * 3), 3);
      geometry.setAttribute(name, attribute.setUsage(THREE.DynamicDrawUsage));
    }
    geometry.setDrawRange(0, 0);
    return geometry;
  }

  makePoints(size) {
    const geometry = this.pointGeometry(1024);
    const points = new THREE.Points(geometry, new THREE.PointsMaterial({
      size, vertexColors: true, transparent: true, opacity: 0.95,
      depthWrite: true, sizeAttenuation: true,
    }));
    points.frustumCulled = false;
    points.userData.count = 0;
    return points;
  }

  buildPointsLayer() {
    this.cloud = this.makePoints(0.055);
    this.scan = this.makePoints(0.08);
    this.layers.pointcloud = this.cloud;
    this.layers.scan2d = this.scan;
    this.scene.add(this.cloud, this.scan);
  }

  /// Fill a point layer from ROS x,y,z triples. `colorize` takes the height.
  fillPoints(layer, positions, colorize) {
    const total = positions.length / 3;
    const stride = Math.max(1, Math.ceil(total / MAX_POINTS));
    const needed = Math.ceil(total / stride);
    if (needed > layer.geometry.attributes.position.count) {
      const capacity = Math.min(MAX_POINTS, 2 ** Math.ceil(Math.log2(needed)));
      layer.geometry.dispose();
      layer.geometry = this.pointGeometry(capacity);
    }
    const target = layer.geometry.attributes.position;
    const colors = layer.geometry.attributes.color;
    let low = Infinity;
    let high = -Infinity;
    if (colorize) {
      for (let index = 0; index < total; index += stride) {
        const height = positions[index * 3 + 2];
        if (height < low) low = height;
        if (height > high) high = height;
      }
    }
    const span = Math.max(high - low, 0.8);
    const color = new THREE.Color();
    const light = isLightTheme();
    const scanColor = light ? SCAN_COLOR_LIGHT : SCAN_COLOR;
    let written = 0;
    for (let index = 0; index < total; index += stride) {
      const offset = index * 3;
      target.setXYZ(written, positions[offset], positions[offset + 2], -positions[offset + 1]);
      if (colorize) heightColor((positions[offset + 2] - low) / span, color, light);
      else color.copy(scanColor);
      colors.setXYZ(written, color.r, color.g, color.b);
      written += 1;
    }
    for (const attribute of [target, colors]) {
      // Each sample replaces the entire visible prefix, even before the next draw.
      attribute.clearUpdateRanges();
      if (written > 0) {
        attribute.addUpdateRange(0, written * attribute.itemSize);
        attribute.needsUpdate = true;
      }
    }
    layer.geometry.setDrawRange(0, written);
    layer.userData.count = written;
    this.requestRender();
  }

  /// 3D point cloud, colored by height.
  setPoints(positions) {
    this.lastPointPositions = positions;
    this.fillPoints(this.cloud, positions, true);
  }

  /// 2D lidar returns, one flat color so they read as a scan rather than a cloud.
  setScan(positions) {
    this.lastScanPositions = positions;
    this.fillPoints(this.scan, positions, false);
  }

  setScanPose(x, y, yaw) {
    this.scan.position.copy(toScene(x, y));
    this.scan.rotation.y = yaw;
    this.requestRender();
  }

  buildPoseLayer() {
    const layer = new THREE.Group();
    const shape = new THREE.Shape([
      new THREE.Vector2(0.62, 0), new THREE.Vector2(-0.38, 0.34),
      new THREE.Vector2(-0.22, 0), new THREE.Vector2(-0.38, -0.34),
    ]);
    const bodyMat = new THREE.MeshBasicMaterial({ color: POSE_COLOR, side: THREE.DoubleSide });
    const body = new THREE.Mesh(
      new THREE.ShapeGeometry(shape),
      bodyMat,
    );
    body.rotation.x = -Math.PI / 2;
    body.position.y = 0.012;
    const haloMat = new THREE.MeshBasicMaterial({ color: POSE_COLOR, transparent: true, opacity: 0.55, side: THREE.DoubleSide });
    const halo = new THREE.Mesh(
      new THREE.RingGeometry(0.5, 0.58, 48),
      haloMat,
    );
    halo.rotation.x = -Math.PI / 2;
    halo.position.y = 0.01;
    // A short mast keeps the robot findable from steep oblique angles.
    const mastMat = new THREE.MeshBasicMaterial({ color: POSE_COLOR });
    const mast = new THREE.Mesh(
      new THREE.CylinderGeometry(0.03, 0.03, 0.7, 8),
      mastMat,
    );
    mast.position.y = 0.35;
    this.robot = new THREE.Group();
    this.robot.add(body, halo, mast);
    this.robot.visible = false;
    const trailGeometry = new THREE.BufferGeometry();
    trailGeometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(TRAIL_LIMIT * 3), 3));
    trailGeometry.setDrawRange(0, 0);
    const trailMat = new THREE.LineBasicMaterial({
      color: POSE_COLOR, transparent: true, opacity: 0.7,
    });
    this.poseColoredMaterials = [bodyMat, haloMat, mastMat, trailMat];
    this.trail = new THREE.Line(trailGeometry, trailMat);
    this.trail.frustumCulled = false;
    layer.add(this.robot, this.trail);
    this.layers.pose = layer;
    this.scene.add(layer);
  }

  setLayer(name, on) {
    const layer = this.layers[name];
    if (layer) layer.visible = Boolean(on);
    this.requestRender();
  }

  setFollow(on) {
    this.follow = Boolean(on);
    if (this.follow && this.hasPose) this.shiftTo(toScene(this.poseX, this.poseY));
    this.requestRender();
  }

  setViewMode(mode) {
    const next = mode === "2d" ? "2d" : "3d";
    if (this.viewMode === next) return;
    const prev = this.viewMode;
    this.viewMode = next;
    const target = this.controls.target.clone();
    const currentOffset = this.camera.position.clone().sub(target);
    const dist = Math.max(8, Math.min(100, currentOffset.length() || DEFAULT_OFFSET.length()));
    const damping = this.controls.enableDamping;
    this.controls.enableDamping = false;
    if (next === "2d") {
      if (prev === "3d" && currentOffset.lengthSq() > 0.1) {
        this.saved3dOffset.copy(currentOffset);
      }
      this.controls.enableRotate = false;
      this.controls.mouseButtons.LEFT = THREE.MOUSE.PAN;
      this.controls.touches.ONE = THREE.TOUCH.PAN;
      this.camera.position.set(target.x, dist, target.z - 0.01);
    } else {
      this.controls.enableRotate = true;
      this.controls.mouseButtons.LEFT = THREE.MOUSE.ROTATE;
      this.controls.touches.ONE = THREE.TOUCH.ROTATE;
      const restore = this.saved3dOffset.lengthSq() > 0.1 ? this.saved3dOffset : DEFAULT_OFFSET;
      this.camera.position.copy(target).add(restore);
    }
    this.controls.update();
    this.controls.enableDamping = damping;
    this.requestRender();
  }

  /// Move target and camera together so the orbit offset is preserved.
  shiftTo(target) {
    const delta = target.clone().sub(this.controls.target);
    delta.y = 0;
    this.controls.target.add(delta);
    this.camera.position.add(delta);
  }

  resetView() {
    const target = this.follow && this.hasPose ? toScene(this.poseX, this.poseY) : this.home.clone();
    target.y = 0;
    const damping = this.controls.enableDamping;
    this.controls.enableDamping = false;
    this.controls.target.copy(target);
    if (this.viewMode === "2d") {
      const dist = Math.max(8, Math.min(100, this.camera.position.distanceTo(this.controls.target) || DEFAULT_OFFSET.length()));
      this.camera.position.set(target.x, dist, target.z - 0.01);
    } else {
      this.camera.position.copy(target).add(DEFAULT_OFFSET);
    }
    this.controls.update();
    this.controls.enableDamping = damping;
    this.requestRender();
  }

  setHome(x, y) {
    this.home.set(x, 0, -y);
    if (!this.hasPose) this.resetView();
  }

  setPose(x, y, yaw) {
    const target = toScene(x, y);
    target.y = 0;
    const first = !this.hasPose;
    this.hasPose = true;
    this.poseX = x;
    this.poseY = y;
    this.robot.position.copy(target);
    this.robot.rotation.y = yaw;
    this.robot.visible = true;
    const last = this.trailPoints[this.trailPoints.length - 1];
    if (!last || Math.hypot(last[0] - x, last[1] - y) > 0.06) {
      this.trailPoints.push([x, y]);
      if (this.trailPoints.length > TRAIL_LIMIT) this.trailPoints.shift();
      const positions = this.trail.geometry.attributes.position;
      this.trailPoints.forEach(([pointX, pointY], index) => positions.setXYZ(index, pointX, 0.01, -pointY));
      positions.needsUpdate = true;
      this.trail.geometry.setDrawRange(0, this.trailPoints.length);
    }
    if (this.follow) {
      if (first) {
        this.controls.target.copy(target);
        this.camera.position.copy(target).add(DEFAULT_OFFSET);
      } else {
        this.shiftTo(target);
      }
    }
    this.requestRender();
  }

  /// grid: { width, height, resolution, x, y, yaw, cells } in ROS map frame.
  setGrid(grid) {
    this.lastGrid = grid;
    if (this.gridMesh) {
      this.layers.grid.remove(this.gridMesh);
      disposeObject(this.gridMesh);
      this.gridMesh = null;
    }
    if (!grid) {
      this.requestRender();
      return;
    }
    const { width, height, resolution } = grid;
    const canvas = window.gatewayGridRaster(grid);
    const texture = new THREE.CanvasTexture(canvas);
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 4;
    const meshWidth = width * resolution;
    const meshHeight = height * resolution;
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(meshWidth, meshHeight),
      new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false }),
    );
    mesh.rotation.x = -Math.PI / 2;
    const anchor = new THREE.Group();
    // Cell (0,0) is the lower-left corner of the grid, so the plane centre sits
    // half an extent away from the origin, rotated with the map.
    anchor.position.copy(toScene(grid.x, grid.y, 0.004));
    anchor.rotation.y = grid.yaw || 0;
    mesh.position.x = meshWidth / 2;
    mesh.position.z = -meshHeight / 2;
    anchor.add(mesh);
    this.gridMesh = anchor;
    this.layers.grid.add(anchor);
    this.requestRender();
  }

  /// scene: { objects: [{ label, x, y, yaw, size_x, size_y, size_z }],
  ///          regions: [{ name, points_xy }] }
  setScene(scene) {
    this.lastSceneData = scene;
    const light = isLightTheme();
    const regionColor = light ? REGION_COLOR_LIGHT : REGION_COLOR;
    const objectColor = light ? OBJECT_COLOR_LIGHT : OBJECT_COLOR;
    const regionLabelColor = light ? "#4338ca" : "#c7d2fe";
    const objectLabelColor = light ? "#b45309" : "#fde68a";
    const layer = this.layers.scene;
    disposeObject(layer);
    layer.clear();
    this.labels = [];
    for (const region of scene?.regions || []) {
      const points = region.points_xy || [];
      if (points.length < 6) continue;
      const outlinePoints = [];
      let sumX = 0;
      let sumY = 0;
      for (let index = 0; index + 1 < points.length; index += 2) {
        outlinePoints.push(toScene(points[index], points[index + 1], 0.025));
        sumX += points[index];
        sumY += points[index + 1];
      }
      const shape = new THREE.Shape(outlinePoints.map((point) => new THREE.Vector2(point.x, point.z)));
      const geometry = new THREE.ShapeGeometry(shape);
      geometry.rotateX(Math.PI / 2);
      const fill = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
        color: regionColor, transparent: true, opacity: light ? 0.14 : 0.16, depthWrite: false, side: THREE.DoubleSide,
      }));
      fill.position.y = 0.02;
      const outline = new THREE.LineLoop(
        new THREE.BufferGeometry().setFromPoints(outlinePoints),
        new THREE.LineBasicMaterial({ color: regionColor, transparent: true, opacity: 0.9 }),
      );
      layer.add(fill, outline);
      const count = points.length / 2;
      if (region.name) this.addLabel(layer, region.name, regionLabelColor, toScene(sumX / count, sumY / count, 0.5));
    }
    for (const object of scene?.objects || []) {
      const position = toScene(object.x || 0, object.y || 0, object.z || 0);
      const box = new THREE.Group();
      box.position.copy(position);
      box.rotation.y = object.yaw || 0;
      const sizeX = Number(object.size_x) || 0;
      const sizeY = Number(object.size_y) || 0;
      const sizeZ = Number(object.size_z) || 0;
      let top = 0.75;
      if (sizeX > 0 && sizeY > 0 && sizeZ > 0) {
        const geometry = new THREE.BoxGeometry(sizeX, sizeZ, sizeY);
        const fill = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({
          color: objectColor, transparent: true, opacity: 0.14, depthWrite: false,
        }));
        const edges = new THREE.LineSegments(
          new THREE.EdgesGeometry(geometry),
          new THREE.LineBasicMaterial({ color: objectColor, transparent: true, opacity: 0.95 }),
        );
        box.add(fill, edges);
        top = sizeZ / 2 + 0.3;
      } else {
        const marker = new THREE.Mesh(
          new THREE.OctahedronGeometry(0.18),
          new THREE.MeshBasicMaterial({ color: objectColor }),
        );
        box.add(marker);
      }
      layer.add(box);
      if (object.label) this.addLabel(layer, object.label, objectLabelColor, position.clone().add(new THREE.Vector3(0, top, 0)));
    }
    this.requestRender();
  }

  addLabel(layer, text, color, position) {
    const sprite = makeLabel(String(text), color);
    sprite.position.copy(position);
    layer.add(sprite);
    this.labels.push(sprite);
  }

  /// Labels keep a readable on-screen size at any zoom and fade out far away.
  scaleLabels() {
    for (const label of this.labels) {
      const distance = this.camera.position.distanceTo(label.position);
      const height = distance * 0.018;
      label.scale.set(height * label.userData.aspect, height, 1);
      label.material.opacity = Math.min(1, Math.max(0, 1 - (distance - 42) / 22));
    }
  }

  stats() {
    return { points: this.cloud.userData.count + this.scan.userData.count, trail: this.trailPoints.length };
  }

  requestRender() {
    if (this.disposed || this.frame) return;
    this.frame = requestAnimationFrame(time => this.tick(time));
  }

  tick(time) {
    this.frame = 0;
    if (this.disposed) return;
    if (this.interacting) {
      const interval = time - this.previousFrame;
      if (this.previousFrame) {
        this.frameAverage += 0.12 * (Math.min(interval, 60) - this.frameAverage);
      }
      this.previousFrame = time;
      if (this.frameAverage > 18.5) {
        const ratio = this.renderer.getPixelRatio();
        this.dragRatio = Math.max(Math.min(0.55, this.fullRatio), ratio * 0.8);
        if (this.dragRatio < ratio) this.renderer.setPixelRatio(this.dragRatio);
        this.frameAverage = 16.7;
      }
    }
    const moving = this.controls.update();
    this.scaleLabels();
    if (this.container.clientWidth && this.container.clientHeight) this.renderer.render(this.scene, this.camera);
    if (moving) this.requestRender();
  }

  resize() {
    if (this.disposed) return;
    const width = this.container.clientWidth;
    const height = this.container.clientHeight;
    if (!width || !height) return;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height, false);
    this.requestRender();
  }

  dispose() {
    this.disposed = true;
    window.removeEventListener("robonix:theme", this.onThemeChange);
    clearTimeout(this.restoreTimer);
    cancelAnimationFrame(this.frame);
    this.resizeObserver.disconnect();
    this.controls.dispose();
    disposeObject(this.scene);
    // Switching views often would otherwise exhaust the browser's WebGL contexts.
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.renderer.domElement.remove();
  }
}

window.RobonixPerception3D = {
  create(container) {
    return new MapScene(container);
  },
};
