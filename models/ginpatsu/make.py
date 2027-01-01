"""Ginpatsu-chan in the colours of the icon, with clothes to choose from.
python3 -I make.py <original.vrm> <result.vrm> [thumbnail.png]   (numpy, Pillow)"""
import io, json, struct, sys
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

src, out = sys.argv[1:3]
b = open(src, 'rb').read(); n = struct.unpack('<I', b[12:16])[0]
j = json.loads(b[20:20 + n]); B = b[28 + n:]
views = [bytes(B[v.get('byteOffset', 0):][:v['byteLength']]) for v in j['bufferViews']]
T = {5121: 'u1', 5123: 'u2', 5125: 'u4', 5126: 'f4'}; W = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}

def acc(i):
    a = j['accessors'][i]
    return np.frombuffer(views[a['bufferView']], T[a['componentType']], a['count'] * W[a['type']], a.get('byteOffset', 0)).reshape(a['count'], -1).copy()

def add_view(data, target=None):
    j['bufferViews'].append({'buffer': 0, 'byteLength': len(data), **({'target': target} if target else {})}); views.append(data)
    return len(views) - 1

def add_acc(a, kind, ctype, target):
    a = a.astype(T[ctype]); d = {'bufferView': add_view(a.tobytes(), target), 'componentType': ctype, 'count': len(a), 'type': kind}
    if kind == 'VEC3': d.update(min=a.min(0).tolist(), max=a.max(0).tolist())
    j['accessors'].append(d); return len(j['accessors']) - 1

def image(i): return Image.open(io.BytesIO(views[j['images'][i]['bufferView']])).convert('RGBA')
def png(im):
    f = io.BytesIO(); im.save(f, 'PNG', optimize=True); return f.getvalue()
def put(i, rgb, alpha=None):
    a = np.asarray(image(i)); a = np.dstack([np.clip(rgb, 0, 255).astype('u1'), a[..., 3] if alpha is None else alpha])
    views[j['images'][i]['bufferView']] = png(Image.fromarray(a))
def rgb(i): return np.asarray(image(i)).astype(float)[..., :3]

coat0, shirt0 = image(17), image(16)
INK, CREAM, AMBER = np.array([20, 20, 27.]), np.array([250, 245, 234.]), np.array([240, 158, 48.])
# eyes: the yellow becomes the amber of the icon, light and dark parts stay
e = rgb(4); light = e[..., :2].max(-1, keepdims=True) / 255; white = e[..., 2:] / 255
put(4, (AMBER * np.minimum(1, light * 1.08)) * (1 - white) + 255 * white * light)
# hair: warm paper white
for i in (21, 23):
    h = rgb(i).mean(-1, keepdims=True) / 255; put(i, CREAM * np.clip(0.50 + 0.56 * h, 0, 1))
# jacket: ink; the piping becomes cream, the buttons stay golden
c = rgb(17); lum = c.mean(-1, keepdims=True); gold = ((c[..., :1] - c[..., 2:]) > 25)
line = np.clip((lum - 75) / 90, 0, 1)
put(17, np.where(gold, c, INK * (0.55 + lum / 62) * (1 - line) + CREAM * line))
# bow: ink with cream stripes
c = rgb(20); red = np.clip((c[..., :1] - c[..., 1:2]) / 50, 0, 1); lum = c.mean(-1, keepdims=True); pale = np.clip((lum - 120) / 60, 0, 1)
k = np.maximum(red, pale * 0.6); put(20, INK * (0.7 + lum / 90) * (1 - k) + CREAM * 0.9 * k)

V = j['extensions']['VRM']
for m in V['materialProperties']:
    vec = m['vectorProperties']
    if 'HAIR' in m['name']: vec['_OutlineColor'] = [0.16, 0.14, 0.14, 1]
    if 'Tops' in m['name'] or 'Bottoms' in m['name'] or 'Tie' in m['name']:
        vec['_ShadeColor'] = [0.8, 0.8, 0.84, 1]; vec['_OutlineColor'] = [0.03, 0.03, 0.04, 1]

# --- skirts ---
body = j['meshes'][1]; prim = next(p for p in body['primitives'] if 'Bottoms' in j['materials'][p['material']]['name'])
body['primitives'].remove(prim)
bodynode = next(i for i, x in enumerate(j['nodes']) if x.get('mesh') == 1); skin = j['nodes'][bodynode]['skin']
joints = j['skins'][skin]['joints']; slot = {j['nodes'][x]['name']: i for i, x in enumerate(joints)}
used, idx = np.unique(acc(prim['indices']).ravel(), return_inverse=True)
base = {k: acc(a)[used] for k, a in prim['attributes'].items()}
WAIST, HEM = 0.95, 0.745
full = np.zeros((len(used), len(joints)))
for c in range(4): np.add.at(full, (np.arange(len(used)), base['JOINTS_0'][:, c].astype(int)), base['WEIGHTS_0'][:, c])

skinprim = next(p for p in body['primitives'] if '_Body_' in j['materials'][p['material']]['name'])
sv = np.unique(acc(skinprim['indices'])); at = {k: acc(a)[sv] for k, a in skinprim['attributes'].items()}
hip = (at['POSITION'][:, 1] > 0.6) & (at['POSITION'][:, 1] < 1.05) & (abs(at['POSITION'][:, 0]) < 0.19)
skinP = at['POSITION'][hip]; skinF = np.zeros((len(skinP), len(joints)))
for c in range(4): np.add.at(skinF, (np.arange(len(skinP)), at['JOINTS_0'][hip, c].astype(int)), at['WEIGHTS_0'][hip, c])
skinF[:, [i for s, i in slot.items() if '_Hand' in s or 'Arm' in s]] = 0; skinP, skinF = skinP[skinF.sum(1) > .5], skinF[skinF.sum(1) > .5]

def smooth(x): x = np.clip(x, 0, 1); return x * x * (3 - 2 * x)

def finer(P, N, U, F, I):
    """every triangle becomes four"""
    edge = {}; new = []
    def mid(a, c):
        key = (min(a, c), max(a, c))
        if key not in edge: edge[key] = len(P) + len(new); new.append(key)
        return edge[key]
    tri = []
    for a, c, d in I.reshape(-1, 3):
        x, y, z = mid(a, c), mid(c, d), mid(d, a); tri += [a, x, z, x, c, y, z, y, d, x, y, z]
    q = np.array(new); join = lambda A: np.vstack([A, (A[q[:, 0]] + A[q[:, 1]]) / 2])
    return join(P), join(N), join(U), join(F), np.array(tri)

def cloth(length, lines=True):
    """ink with pleats and two cream lines at the hem, at the same distance from it in every skirt"""
    H = 1024; im = Image.new('RGB', (1024, H)); px = np.zeros((H, 1024, 3)); v = (np.arange(H) + .5) / H
    u = np.arange(1024) / 1024 * 36; saw = u % 1
    px[:] = INK * (0.8 + 1.5 * smooth(saw)[None, :, None])
    fall = np.clip((v - 0.59) / 0.39, 0, 1) * length          # metres down from the hip
    for d, w in ((0.030, 0.0065), (0.045, 0.0025)) if lines else ():
        k = np.clip(1.5 - np.abs(length - fall - d) / (w / 2), 0, 1)[:, None, None]; px = px * (1 - k) + CREAM * 0.93 * k
    px[v < 0.34] = INK * 0.8
    return Image.fromarray(np.clip(px, 0, 255).astype('u1'))

def material(name, im, like=None):
    """a new material like the skirt (or another one), with a picture of its own"""
    j['images'].append({'name': name, 'mimeType': 'image/png', 'bufferView': add_view(png(im))})
    j['textures'].append({**j['textures'][18], 'source': len(j['images']) - 1}); t = len(j['textures']) - 1
    old = prim['material'] if like is None else like
    m = json.loads(json.dumps(j['materials'][old])); m['name'] = name; m['pbrMetallicRoughness']['baseColorTexture']['index'] = t
    j['materials'].append(m); p = json.loads(json.dumps(V['materialProperties'][old])); p['name'] = name
    p['textureProperties'].update(_MainTex=t, _ShadeTexture=t); V['materialProperties'].append(p)
    return len(j['materials']) - 1

def mesh(P, N, U, F, I, mat):
    top = np.argsort(-F, 1)[:, :4]; w = np.take_along_axis(F, top, 1); w /= w.sum(1, keepdims=True); top[w == 0] = 0
    N = N / np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-9)
    attrs = {'POSITION': add_acc(P, 'VEC3', 5126, 34962), 'NORMAL': add_acc(N, 'VEC3', 5126, 34962), 'TEXCOORD_0': add_acc(U, 'VEC2', 5126, 34962),
             'JOINTS_0': add_acc(top, 'VEC4', 5123, 34962), 'WEIGHTS_0': add_acc(w, 'VEC4', 5126, 34962)}
    return {'mode': 4, 'indices': add_acc(np.asarray(I).reshape(-1, 1), 'SCALAR', 5125, 34963), 'attributes': attrs, 'material': mat}

def node(label, *prims):
    """wear|id|name|worn[|when it is seen]: an entry of the clothes menu; part|when: a thing that belongs to one"""
    for one in prims:
        j['meshes'].append({'name': label, 'primitives': [one]}); j['nodes'].append({'name': label, 'mesh': len(j['meshes']) - 1, 'skin': skin})
        parent = next((x for x in j['nodes'] if bodynode in x.get('children', [])), None)
        (parent['children'] if parent else j['scenes'][0]['nodes']).append(len(j['nodes']) - 1)
        label = 'part|' + str(label.split('|')[1]) if label.startswith('wear') else label

def take(key):
    """a part of the body mesh by the name of its material, with only its own vertices"""
    p = next(p for p in body['primitives'] if key in j['materials'][p['material']]['name'])
    u, i = np.unique(acc(p['indices']).ravel(), return_inverse=True); at = {k: acc(a)[u] for k, a in p['attributes'].items()}
    F = np.zeros((len(u), len(joints)))
    for c in range(4): np.add.at(F, (np.arange(len(u)), at['JOINTS_0'][:, c].astype(int)), at['WEIGHTS_0'][:, c])
    return p, [at['POSITION'].astype(float), at['NORMAL'].astype(float), at['TEXCOORD_0'].astype(float), F, i.reshape(-1, 3)]

def keep(m, good):
    """only the triangles that are wanted"""
    P, N, U, F, I = m; u, i = np.unique(I[good].ravel(), return_inverse=True)
    return [P[u], N[u], U[u], F[u], i.reshape(-1, 3)]

SKIRTS = [('short', HEM, 0, 0, 0), ('knee', 0.43, 0.08, 2, 0), ('long', 0.27, 0.16, 2, 0)]
for number, (name, hem, flare, cuts, worn) in enumerate(SKIRTS, 11):
    P, N, U, F, I = base['POSITION'].astype(float), base['NORMAL'].astype(float), base['TEXCOORD_0'].astype(float), full.copy(), idx.copy()
    for _ in range(cuts): P, N, U, F, I = finer(P, N, U, F, I)
    if cuts:
        t = np.clip((WAIST - P[:, 1]) / (WAIST - HEM), 0, None); low = P[:, 1] < WAIST
        P[low, 1] = WAIST - t[low] * (WAIST - hem)
        P[:, 0] *= 1 + flare * t; P[:, 2] *= 1 + flare * t
        y = P[:, 1]; room = 1 + 0.07 * smooth((0.94 - y) / 0.05) * smooth((y - 0.62) / 0.12); P[:, 0] *= room; P[:, 2] *= room
        wide = 0.09 + 0.06 * smooth((0.7 - y) / 0.3); left = smooth((wide - P[:, 0]) / (2 * wide)); back = smooth(P[:, 2] / 0.12 + 0.4); S = {'L': left, 'R': 1 - left}
        sk = [i for s, i in slot.items() if '_Skirt' in s]
        # sitting, the cloth lies on the thighs: what is below the hips must not hang from them
        core = [i for x, i in slot.items() if x in ('J_Bip_C_Hips', 'J_Bip_C_Spine', 'J_Bip_C_Chest', 'J_Bip_C_UpperChest')]
        stay = smooth((y - 0.77) / 0.15); taken = (F[:, core] * (1 - stay)[:, None]).sum(1); F[:, core] *= stay[:, None]
        for s in 'LR': F[:, slot[f'J_Bip_{s}_UpperLeg']] += taken * S[s]
        # around the hips it moves like the skin under it
        d = ((P[:, None, :] - skinP[None]) ** 2).sum(-1); near = np.exp(-(d - d.min(1, keepdims=True)) / (2 * 0.03 ** 2)); near /= near.sum(1, keepdims=True)
        hug = (smooth((P[:, 2] + 0.10) / 0.08) * smooth((y - 0.66) / 0.10) * smooth((0.97 - y) / 0.04))[:, None]
        F = F * (1 - hug) + (near @ skinF) * hug
        # below the old hem the cloth follows the thighs more than the springs
        move = smooth((0.80 - y) / 0.25) * 0.6
        taken = (F[:, sk] * move[:, None]).sum(1); F[:, sk] *= (1 - move)[:, None]
        for s in 'LR': F[:, slot[f'J_Bip_{s}_UpperLeg']] += taken * S[s]
        # and below the knee the shins
        shin = smooth(((0.53 if name == 'long' else 0.57) - y) / 0.12) * (1 - (0.1 if name == 'long' else 0.5) * back)
        F *= (1 - shin)[:, None]
        for s in 'LR': F[:, slot[f'J_Bip_{s}_LowerLeg']] += shin * S[s]
    one = mesh(P, N, U, F, I, material(f'Skirt_{name}_CLOTH', cloth(WAIST - hem)))
    plain = {**one, 'material': material(f'Skirt_{name}_plain_CLOTH', cloth(WAIST - hem, False))}
    node(f'wear|{number}|clothes/bottom: {name} skirt|{worn}|{number}&3', one)
    node(f'part|{number}&!3', plain)
    print(name, len(P), 'vertices', len(I) // 3, 'triangles')

# --- everyday clothes ---
skinp, skinm = take('_Body_'); shirtp, shirt = take('Tops_01_CLOTH') if False else take('007_02_Tops'); coatp, coat = take('007_01_Tops'); tiep, tie = take('Accessory_Tie')
for p in (shirtp, coatp, tiep): body['primitives'].remove(p)
mid = lambda m: m[0][m[4]].mean(1)
def weights_like(P, Q, G, sigma=0.02):
    d = ((P[:, None] - Q[None]) ** 2).sum(-1); k = np.exp(-(d - d.min(1, keepdims=True)) / (2 * sigma ** 2)); return (k / k.sum(1, keepdims=True)) @ G

def tint(im, colour, keep_shade=0.5, trim=None):
    a = np.asarray(im).astype(float); lum = a[..., :3].mean(-1, keepdims=True) / 255
    base = np.percentile(lum[a[..., 3] > 128], 50); k = np.clip(1 + keep_shade * (np.minimum(lum, base * 1.25) / base - 1), 0.4, 1.25)
    return Image.fromarray(np.dstack([np.clip(np.array(colour) * k, 0, 255), a[..., 3]]).astype('u1'))

KNIT, CHARCOAL = [246, 240, 228], [30, 30, 38]
flat = lambda c: Image.new('RGB', (64, 64), tuple(c))
knit = np.zeros((512, 512, 3)); gx = np.arange(512) / 512; knit[:] = np.array(KNIT) * (0.965 + 0.035 * np.cos(gx * 2 * np.pi * 32))[None, :, None]
ribbed = material('Knit_ribbed_CLOTH', Image.fromarray(knit.astype('u1')))

# a high collar: the skin of the neck, a little wider, folded at the top
c = mid(skinm); neck = keep(skinm, (c[:, 1] > 1.302) & (c[:, 1] < 1.425) & (np.hypot(c[:, 0], c[:, 2]) < 0.11))
P, N, U, F, I = neck; y = P[:, 1]; P = P + N * (0.003 + 0.004 * smooth((y - 1.30) / 0.03) + 0.004 * smooth((y - 1.35) / 0.04))[:, None]
U = np.stack([np.arctan2(P[:, 0], P[:, 2]) / 6.2832 * 1.5 + .5, (1.45 - y) * 4], 1); collar = [P, N, U, F, I]

# trousers: the skin of the legs and hips, wider, straight below the knee
c = mid(skinm); legs = keep(skinm, (c[:, 1] > 0.088) & (c[:, 1] < 1.08) & (abs(c[:, 0]) < 0.25))
P, N, U, F, I = legs; y = P[:, 1]; side = np.where(P[:, 0] > 0, 1., -1.)
axis = np.stack([side * np.interp(y, [0.1, 0.52, 0.80], [0.079, 0.079, 0.082]), y, np.interp(y, [0.1, 0.52, 0.88], [0.030, 0.010, 0.0])], 1)
away = P - axis; r = np.linalg.norm(away, axis=1, keepdims=True); straight = np.interp(y, [0.07, 0.45, 0.62, 0.75], [0.073, 0.070, 0.074, 0.080])[:, None]
leg = 1 - smooth((y - 0.72) / 0.08); leg = leg[:, None]
wide = axis + away / np.maximum(r, 1e-6) * np.maximum(r + 0.008, straight); P2 = wide * leg + (P + N * 0.009) * (1 - leg)
P2[:, 0] = np.where((y < 0.78) & (abs(P2[:, 0]) < 0.004), side * 0.004, P2[:, 0])
P2[y < 0.112, 1] = 0.066
crease = np.abs(np.arctan2(away[:, 0], -away[:, 2]))
trousers = [P2, N * (1 - leg) + away / np.maximum(r, 1e-6) * leg, np.stack([crease / 3.1416, y], 1), F, I]
g = np.zeros((16, 256, 3)); g[:] = np.array(CHARCOAL); g[:, :5] *= 1.5
trouser = material('Trousers_CLOTH', Image.fromarray(np.clip(g, 0, 255).astype('u1')))

# the shirt without its collar is the front of a turtleneck under the jacket
c = mid(shirt); cu = shirt[2][shirt[4]].mean(1); print('shirt uv', cu.min(0), cu.max(0))
flaps = (cu[:, 1] < 0.215) & (abs(cu[:, 0] - 0.5) < 0.2)
front = keep(shirt, ~flaps)
knitted = material('Shirt_knit_CLOTH', tint(shirt0, KNIT, 0.5), shirtp['material'])
jacket = material('Jacket_plain_CLOTH', tint(coat0, CHARCOAL, 0.6), coatp['material'])

def ribs(P):
    """the ribs of the knitting run down the body and along the sleeves, mirrored so that no seam shows"""
    body_u = abs(np.arctan2(P[:, 0], -P[:, 2] * 1.3)) * 0.13 * 2.6; arm_u = abs(np.arctan2(P[:, 2] - 0.01, P[:, 1] - 1.28)) * 0.045 * 2.6
    on = smooth((abs(P[:, 0]) - 0.15) / 0.02); return np.stack([body_u * (1 - on) + arm_u * on, np.where(on > .5, abs(P[:, 0]), P[:, 1])], 1)

# the sweater: the sleeves and the back of the jacket, a new front without an opening
P, N, U, F, I = coat; c = mid(coat); n = N[I].mean(1)
hole = (abs(c[:, 0]) < 0.108) & (c[:, 2] < 0.0) & (n[:, 2] < 0.2)
shell = keep(coat, ~hole)
e = np.sort(np.concatenate([shell[4][:, [0, 1]], shell[4][:, [1, 2]], shell[4][:, [2, 0]]]), 1); e, k = np.unique(e, axis=0, return_counts=True)
rim = np.unique(e[k == 1]); rim = rim[(abs(shell[0][rim, 0]) < 0.3) & (shell[0][rim, 1] < 1.0)]
HEMLINE = np.percentile(shell[0][rim, 1], 90); print('hem', shell[0][rim, 1].min(), HEMLINE, shell[0][rim, 1].max())
low = (abs(shell[0][:, 0]) < 0.25) & (shell[0][:, 1] < HEMLINE); shell[0][low, 1] = HEMLINE
shell = keep(shell, shell[0][shell[4]][:, :, 1].max(1) > HEMLINE + 1e-6)
cloud = np.vstack([coat[0], shirt[0]]); cloudF = np.vstack([coat[3], shirt[3]]); fr = (cloud[:, 2] < 0.01) & (abs(cloud[:, 0]) < 0.16); cloud, cloudF = cloud[fr], cloudF[fr]
nx, ny = 33, 41; xs = np.linspace(-0.13, 0.13, nx); ys = np.linspace(HEMLINE, 1.36, ny); Z = np.full((ny, nx), np.nan)
for a, yy in enumerate(ys):
    for b_, xx in enumerate(xs):
        near = (abs(cloud[:, 0] - xx) < 0.016) & (abs(cloud[:, 1] - yy) < 0.02)
        if near.any(): Z[a, b_] = cloud[near, 2].min()
while np.isnan(Z).any():
    pad = np.pad(Z, 1, constant_values=np.nan); st = np.stack([pad[:-2, 1:-1], pad[2:, 1:-1], pad[1:-1, :-2], pad[1:-1, 2:]])
    with np.errstate(all='ignore'):
        import warnings; warnings.simplefilter('ignore'); Z = np.where(np.isnan(Z), np.nanmean(st, 0), Z)
for _ in range(6):
    pad = np.pad(Z, 1, mode='edge'); Z = (pad[:-2, 1:-1] + pad[2:, 1:-1] + pad[1:-1, :-2] + pad[1:-1, 2:] + 2 * Z) / 6
S_ = Z.copy()
for _ in range(40):
    pad = np.pad(S_, 1, mode='edge'); S_ = (pad[:-2, 1:-1] + pad[2:, 1:-1] + pad[1:-1, :-2] + pad[1:-1, 2:] + 2 * S_) / 6
gy, gx2 = np.gradient(S_, ys, xs); X, Y = np.meshgrid(xs, ys)
Pf = np.stack([X, Y, Z - 0.003 + 0.014 * smooth((abs(X) - 0.108) / 0.018)], -1).reshape(-1, 3); Nf = np.stack([gx2, gy, -np.ones_like(Z)], -1).reshape(-1, 3)
q = np.arange(nx * ny).reshape(ny, nx); If = np.concatenate([np.stack([q[:-1, :-1], q[1:, 1:], q[:-1, 1:]], -1).reshape(-1, 3), np.stack([q[:-1, :-1], q[1:, :-1], q[1:, 1:]], -1).reshape(-1, 3)])
cy = Pf[If].mean(1); If = If[cy[:, 1] < 1.33]
panel = [Pf, Nf, ribs(Pf), weights_like(Pf, cloud, cloudF), If]
shell[2] = ribs(shell[0])

blazer, pullover, uniform = 1, 2, 3
node(f'wear|{blazer}|clothes/top: jacket and turtleneck|0', mesh(*coat, jacket))
node(f'part|{blazer}', mesh(*front, knitted)); high = mesh(*collar, ribbed); node(f'part|{blazer}+{pullover}', high)
node(f'wear|{pullover}|clothes/top: sweater|1', mesh(*shell, ribbed)); node(f'part|{pullover}', mesh(*panel, ribbed))
node(f'wear|{uniform}|clothes/top: school uniform|0', mesh(*coat, coatp['material'])); node(f'part|{uniform}', mesh(*shirt, shirtp['material']), mesh(*tie, tiep['material']))
node('wear|10|clothes/bottom: trousers|1', mesh(*trousers, trouser))

if len(sys.argv) > 3:
    views[j['images'][j['textures'][V['meta']['texture']]['source']]['bufferView']] = open(sys.argv[3], 'rb').read()
V['meta'].update(title='Ginpatsu-chan, ink')
# the clothes menu shows them in this order
ORDER = ['2', '1', '3', '10', '11', '12', '13']
rank = lambda i: ORDER.index(j['nodes'][i]['name'].split('|')[1]) if j['nodes'][i].get('name', '').startswith('wear|') else -1
for one in [*j['nodes'], *j['scenes']]:
    of = 'children' if 'children' in one else 'nodes'
    if any(rank(i) >= 0 for i in one.get(of, [])): one[of].sort(key=rank)
# the relief of the skin is the largest part of the file and is not seen at the size of the desktop
relief = next(i for i, one in enumerate(j['images']) if one.get('name') == '_11')
views[j['images'][relief]['bufferView']] = png(image(relief).convert('RGB').resize((1024, 1024), Image.LANCZOS))
data = bytearray()
for v, d in zip(j['bufferViews'], views):
    data += b'\0' * (-len(data) % 4); v['byteOffset'] = len(data); v['byteLength'] = len(d); data += d
data += b'\0' * (-len(data) % 4); j['buffers'] = [{'byteLength': len(data)}]
t = json.dumps(j, ensure_ascii=False, separators=(',', ':')).encode(); t += b' ' * (-len(t) % 4)
open(out, 'wb').write(struct.pack('<4sII', b'glTF', 2, 28 + len(t) + len(data)) + struct.pack('<I4s', len(t), b'JSON') + t + struct.pack('<I4s', len(data), b'BIN\0') + data)
