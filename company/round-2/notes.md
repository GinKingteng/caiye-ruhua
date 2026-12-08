# R2 · 「自己造组件」这个思路能不能用

## 一、元件库（.rplib）：能做，但解决的不是这个问题

`vendor/zee-rp/scripts/build-library.mjs`（240 行）确实能把 `.rp` / `.rp1` 编译成 RP9/RP11 原生组件库（`document-type=2`、`SavedEdition=2`），并且能通过 `clone-library-widget` 回灌任意原型。

**但元件库装的是「已经能画出来的东西」。**
它解决「复用」——用户拖一个图表组件出来改字改色；
不解决「转换」——把一张手绘 canvas 变成可编辑组件，这一步元件库帮不上忙。

而且元件库本质仍是同一套 DOA 图形，**它不会让写入器多出一个能力**。

## 二、真正卡住的是什么

不是「没有可用的组件」，是**写入器只画矩形，不画任意形状**。

`native-scene.mjs:204` 原来写死：
```js
VectorShape: { ControlPoints: list([]), Shape: int(0), ... }
```
空控制点 + 形状类型 0 = 永远是一个矩形。

`native-scene.mjs:188` 还主动拒绝带路径的元件：
```js
if (item.textRotation || item.effects?.length || ... || item.paths?.length) fail('unsupported transform, effect or path');
```

所以折线、饼环、任意矢量一进来就被挡在门外，只能整块贴图。这就是「视觉有了、可编辑没了」的根。

## 三、钥匙其实一直在仓库里

`vendor/zee-rp/studio/vector-paths.mjs:1780`：
```js
export function buildRp9ControlPointsForSubpaths(subpaths, width, height, { fillRule = 'nonzero' } = {})
```
它把子路径锚点（含进/出贝塞尔手柄、闭合、孔洞绕向）转成 RP9 原生 `ControlPoints`，连「环形图中间要挖空」的绕向都处理了（`outerSign` 判定 + 反转点序 + 交换 in/out 手柄）。

`vendor/zee-rp/studio/export-rp.mjs:883-906` 已经示范了完整编码：
```js
const cpSubpaths = buildRp9ControlPointsForSubpaths(resNode.subpaths, w, h, { fillRule });
const encodedSubpaths = list(cpSubpaths.map(sp => list(sp.map(cp => mapEntry({
  Path: xy(cp.Path.X, cp.Path.Y),
  LowerHandle: xy(cp.LowerHandle.X, cp.LowerHandle.Y),
  HigherHandle: xy(cp.HigherHandle.X, cp.HigherHandle.Y),
  HigherSegmentExists: bool(cp.HigherSegmentExists),
})))));
setBodyField('Shape', int(300));
setBodyField('ControlPoints', encodedSubpaths);
```
`Shape: 300` 就是 Axure 里的「自定义形状（可编辑矢量）」。

**这条链路在我们的转换管线上从来没接上过。**

## 四、已经接上了

改 `vendor/zee-rp/scripts/native-scene.mjs`：
1. 去掉 `:188` 对 `item.paths` 的拒绝
2. `emit()` 里把 `item.paths`（归一化 0..1 锚点）乘上元件宽高变成绝对坐标，调 `buildRp9ControlPointsForSubpaths`
3. 有路径就写 `Shape: int(300)` + 编码后的 `ControlPoints`，没有则退回 `Shape: int(0)`
4. 失败时静默回退到空形状（不让一个畸形路径毁掉整页）

语法检查通过，最小样例写入成功（9076 字节 .rp），`vector-paths.mjs` 在 app 包内存在。

## 五、剩下要做的（这是 R2 的正题）

链路通了，但**还没有人往管道里送路径**。`html-import.mjs` 的图表提取目前只产出两种东西：整块贴图，或矩形柱。

要让「视觉 + 可编辑」同时成立，得让它产出**路径**：
- 折线图 → 每个数据点的连线 = 一条 `closed:false` 的折线路径（描边、无填充）
- 环形/饼图 → 每个扇区 = 一条闭合路径（外弧 + 内弧），`export-rp.mjs` 里的 `pie` 断言就是 `type:2 矢量`
- 任意 SVG 直接内嵌 → 已经有 `svgPaths` 字段位

这样出来的 `.rp`，用户在 Axure 里点中折线就是一条可拖动锚点的曲线，点中扇区就是一个可改颜色的形状——**既是原生的，又和网页长一样**。

## 六、这条路的边界（先说）

- 手绘 canvas 上的**像素**没有语义。我们靠颜色分辨和几何拟合去猜「这是一条折线」，猜错了就是错的路径，比贴图更糟。所以每类图形都要有「拟合度不够就退回贴图」的护栏（柱状图已经这么做了一次）。
- 渐变填充可以原生（已做），**阴影不行**：`native-scene.mjs` 一旦写 `effects` 就会被 Axure 拒绝加载（`:188` 的 fail 是实测结论）。阴影只能继续栅格化，或者接受「没有阴影」。
