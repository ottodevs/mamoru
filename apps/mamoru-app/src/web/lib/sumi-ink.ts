// otto/mamoru#616, #656: the ink stroke of the Security panel, its smoke and the jade seal: what is drawn, once. The formulas are
// shaders: a graphics context runs them as they are (sumi-gl.ts), and without one the stroke, the smoke and the sparks run as
// plain JS compiled from this text (scripts/ink-fields.ts writes sumi-fields.ts; run it after any change here).
// The order of a frame, the grids and what each shader is given are here too, so both painters share them.

/** The span of a signed speed (and of what is worked out from speeds) and of the smoke, where a grid keeps 16 bits a number. */
export const SPAN = { speed: 2000, smoke: 16 }

// `v` is 0 to 1 across the target from the bottom left, `o` what is written, `S` the canvas in CSS px. Every shader works in CSS
// px, y down, except the fluid's grids. rd and wr read and write a grid, whatever it keeps its numbers in (sumi-gl.ts).
// Kept to what every compiler takes: pow never gets a negative base (Direct3D and Metal give no number for it), and no
// index is worked out on the way (WebGL 1).
const NOISE = `
float sq(float x){return x*x;}
float pick(vec4 a,int k){return k<1?a.x:k<2?a.y:k<3?a.z:a.w;}
float h1(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
float vn(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h1(i),h1(i+vec2(1,0)),f.x),mix(h1(i+vec2(0,1)),h1(i+vec2(1,1)),f.x),f.y);}
float fbm(vec2 p){float a=.5,s=0.;for(int i=0;i<4;i++){s+=a*vn(p);p=mat2(1.6,1.2,-1.2,1.6)*p+7.3;a*=.5;}return s/.9375;}
`

const INK = `
uniform vec4 B;uniform float T,G,P,W,K,time,D;uniform vec4 F,U;uniform vec3 J;uniform vec2 N;
float seg(vec2 q,float a,float b,float h){float l=max(b-a,0.);float r=min(h*.62,l*.5);vec2 d=abs(q-vec2((a+b)*.5,0.))-vec2(l*.5,h)+r;return length(max(d,0.))+min(max(d.x,d.y),0.)-r;}
float smin(float a,float b,float k){float h=max(k-abs(a-b),0.)/k;return min(a,b)-h*h*k*.25;}
void main(){
  vec2 p=vec2(v.x,1.-v.y)*S;float L=B.z-B.x,s=(p.x-B.x)/L,c=clamp(s,0.,1.);
  float yc=mix(B.y,B.w,c)-sin(3.1416*c)*T*.13;
  float h=T*.5*(.76+.20*exp(-c*9.)+.24*smoothstep(.80,.97,c));
  float n1=fbm(p*.045+3.1)-.5,n2=vn(p*.36)-.5,n3=vn(p*.12+9.)-.5;
  vec2 q=vec2(s*L,p.y-yc);q.x+=q.y*.30;
  float g=4.5,d=1e3,dt=1e3;
  for(int i=0;i<4;i++){
    float a=float(i)*L*.25+(i>0?g:0.),b=float(i+1)*L*.25-(i<3?g:0.);
    dt=min(dt,seg(q,a,b,h*.9));
    float ja=i>0?J[i-1]:0.,jb=i<3?J[i]:0.;
    a-=ja*(g+5.);b+=jb*(g+5.);
    if(F[i]>.002)d=smin(d,seg(q,a,mix(a+2.,b,F[i]),h),5.);
  }
  float rough=n1*5.5+n3*2.2+n2*1.5;d+=rough;dt+=n1*3.+n2*.9;
  int k=int(clamp(floor(s*4.),0.,3.));float tl=fract(clamp(s,0.,.9999)*4.);
  float sx=clamp(s*4.-.5,0.,2.999);int ka=int(floor(sx));float wet=mix(pick(U,ka),pick(U,ka+1),smoothstep(.2,.8,fract(sx)));
  float j=pick(vec4(J,0.),k);
  float dry=.60*smoothstep(.38,1.,tl)*(1.-j)+.30*smoothstep(.70,1.,c)*(F.w)+.08;
  float y=(p.y-yc)/T;
  float br=fbm(vec2(s*L*.011,y*13.+n1*1.6))*.62+vn(vec2(s*L*.028,y*T*1.05+n1*4.))*.38;
  float cut=dry*.66*(1.-.55*wet)-.06;
  float cover=smoothstep(cut-.05,cut+.10,br);
  float in_=smoothstep(.9,-.9,d);
  float pool=exp(-abs(d+1.6)/2.)*in_;
  float fib=smoothstep(.32,.74,fbm(p*.13+n1*2.2));
  float R=2.2+10.*wet;
  float halo=exp(-max(d,0.)/R)*(.12+.30*wet)*(.20+.80*fib)*(1.-in_);
  vec3 ink=mix(vec3(.205,.198,.184),vec3(.058,.057,.052),clamp(br*.95+pool*.4+wet*.3,0.,1.));
  float A=max(in_*cover*(.90+.10*br),halo*.75);
  // a recovery is waiting: the ink is washed out with water
  ink=mix(ink,vec3(.50,.475,.43),W*.92);A*=1.-W*(.36+.14*fib);
  // emerald under the ink: it shows through the dry gaps, the veins and the edge
  float sw=smoothstep(K+.04,K-.16,s),front=exp(-abs(s-K)*13.)*step(.001,P);
  float E=(G*.62+P*1.25)*sw+front*P*1.3;
  float Em=(G*.62+P*1.25)*smoothstep(K+.10,K-.34,s)+exp(-abs(s-K)*5.)*step(.001,P)*P*.8;
  float vein=smoothstep(.050,.0,abs(fbm(p*vec2(.021,.062)+vec2(time*.10,-time*.05))-.5));
  float gap=in_*(1.-cover);
  float rim=exp(-abs(d-.6)/(1.6+3.6*P));
  float lit=clamp((gap*.95+vein*in_*.80*(.70+P)+rim*.34)*E,0.,1.4);
  vec3 em=mix(vec3(.184,.365,.314),vec3(.33,.52,.44),clamp(lit*.8+P*.35,0.,1.));
  em=mix(em,vec3(.93,.94,.84),clamp(P*lit*1.25-.42,0.,.92));
  float m=clamp(lit,0.,1.);
  vec3 col=mix(ink,em,m);A=max(A,m*max(in_,rim*.9));
  float mist=exp(-max(d,0.)/(9.+34.*P))*(1.-in_)*Em*(.10+.17*P)*smoothstep(0.,46.,S.y-p.y)*smoothstep(N.x,N.x+34.,p.x)*smoothstep(N.y,N.y-34.,p.x);
  // dry track where a step is still missing
  float tin=smoothstep(.9,-.9,dt),trim=exp(-abs(dt+.6)/1.1);
  float ta=(tin*(.34+.16*vn(vec2(s*L*.03,y*14.)))+trim*.44);vec3 tc=mix(vec3(.80,.765,.69),vec3(.60,.565,.50),trim*.8);
  ta*=(1.-W*.25)*(1.-in_);
  vec3 out_=tc*ta;float oa=ta;
  out_=em*mist*(1.-D)+out_*(1.-mist*(1.-D));oa=mist*(1.-D)+oa*(1.-mist*(1.-D));
  out_=col*A+out_*(1.-A);oa=A+oa*(1.-A);
  out_+=mix(vec3(.30,.50,.42),vec3(.86,.88,.76),clamp(mist*2.6-.25,0.,.8))*mist*D*1.7+vec3(.80,.84,.72)*rim*P*D*.16;
  o=vec4(out_,clamp(oa,0.,1.));
}`

const ADV = `
uniform sampler2D V,Q;uniform float dt,span;uniform vec4 k;void main(){vec2 c=v-dt*rd(V,v,SV).xy/S;o=wr(rd(Q,c,span)*exp(-dt*k),span);}`

// velocity: lift from the ink, a slow side drift, confinement so the smoke curls
const FORCE = `
uniform sampler2D V,Q,C;uniform vec2 e;uniform float dt,time,lift,curl,H;uniform vec4 puff;
void main(){
  vec2 u=rd(V,v,SV).xy;vec2 q=rd(Q,v,SD).xy;
  float l=abs(rd(C,v-vec2(e.x,0),SV).x),r=abs(rd(C,v+vec2(e.x,0),SV).x),b=abs(rd(C,v-vec2(0,e.y),SV).x),t=abs(rd(C,v+vec2(0,e.y),SV).x),c=rd(C,v,SV).x;
  vec2 n=vec2(t-b,l-r);n/=length(n)+1e-3;
  u+=dt*curl*n*c*vec2(1.,1.);
  vec2 p=v*S;
  float m_=min(q.x+q.y,1.3);u.y+=dt*lift*(min(q.x,1.4)+q.y*.7)*(.55+.9*vn(vec2(p.x*.03,time*1.3)));
  vec2 w=vec2(fbm(p*.013+vec2(time*.7,-time*1.1)),fbm(p*.013+vec2(9.-time*.6,4.-time*.9)))-.5,w2=vec2(vn(p*.052+vec2(3.,-time*3.2)),vn(p*.052+vec2(17.,-time*2.8)))-.5;
  u+=dt*(w*vec2(2300.,1200.)+w2*vec2(1500.,1100.))*m_;
  if(puff.w>0.){vec2 d=(p-puff.xy);float m=length(d);u+=normalize(d+1e-3)*exp(-sq((m-puff.z)/16.))*puff.w;}
  o=wr(vec4(clamp(u,-900.,900.),0.,1.),SV);
}`
const CURL = `
uniform sampler2D V;uniform vec2 e;void main(){o=wr(vec4(.5*(rd(V,v+vec2(e.x,0),SV).y-rd(V,v-vec2(e.x,0),SV).y-rd(V,v+vec2(0,e.y),SV).x+rd(V,v-vec2(0,e.y),SV).x),0.,0.,1.),SV);}`
const DIV = `
uniform sampler2D V;uniform vec2 e;void main(){o=wr(vec4(.5*(rd(V,v+vec2(e.x,0),SV).x-rd(V,v-vec2(e.x,0),SV).x+rd(V,v+vec2(0,e.y),SV).y-rd(V,v-vec2(0,e.y),SV).y),0.,0.,1.),SV);}`
const PRES = `
uniform sampler2D V,Q;uniform vec2 e;void main(){o=wr(vec4((rd(Q,v+vec2(e.x,0),SV).x+rd(Q,v-vec2(e.x,0),SV).x+rd(Q,v+vec2(0,e.y),SV).x+rd(Q,v-vec2(0,e.y),SV).x-rd(V,v,SV).x)*.25,0.,0.,1.),SV);}`
const GRAD = `
uniform sampler2D V,Q;uniform vec2 e;void main(){vec2 u=rd(V,v,SV).xy-.5*vec2(rd(Q,v+vec2(e.x,0),SV).x-rd(Q,v-vec2(e.x,0),SV).x,rd(Q,v+vec2(0,e.y),SV).x-rd(Q,v-vec2(0,e.y),SV).x);o=wr(vec4(u,0.,1.),SV);}`

// smoke is born along the stroke (window E.xy of it), in uneven plumes
const EMIT = `
uniform sampler2D Q;uniform vec4 B,E;uniform float T,time,dt;uniform vec4 puff;
void main(){
  vec2 p=vec2(v.x,1.-v.y)*S;float L=B.z-B.x,s=(p.x-B.x)/L,c=clamp(s,0.,1.);
  float yc=mix(B.y,B.w,c)-sin(3.1416*c)*T*.13;
  float m=exp(-sq((p.y-yc+T*.22)/(T*.30)))*smoothstep(E.x-.02,E.x+.03,s)*smoothstep(E.y+.02,E.y-.03,s);
  float pl=smoothstep(.36,.74,fbm(vec2(p.x*.050,p.y*.055+time*2.6)))*1.55+.10;
  float r=E.z*m*pl;
  float ring=puff.w>0.?exp(-sq((length(p-vec2(puff.x,S.y-puff.y))-puff.z)/9.))*fbm(p*.09)*1.5:0.;
  o=wr(rd(Q,v,SD)+vec4(dt*(r*5.2+ring*puff.w*.012),dt*r*E.w*5.,0.,0.),SD);
}`
const SMOKE = `
uniform sampler2D Q;uniform vec2 e;uniform float D;
void main(){
  vec2 q=rd(Q,v,SD).xy;float l=rd(Q,v-vec2(e.x,0),SD).x,r=rd(Q,v+vec2(e.x,0),SD).x,b=rd(Q,v-vec2(0,e.y),SD).x,t=rd(Q,v+vec2(0,e.y),SD).x;
  vec2 g=vec2(r-l,t-b);vec2 p=v*S;
  float ed=smoothstep(0.,26.,p.x)*smoothstep(0.,26.,S.x-p.x)*smoothstep(0.,60.,S.y-p.y)*smoothstep(0.,20.,p.y);
  float rho=max(q.x,0.),lt=max(q.y,0.);
  float a=1.-exp(-rho*1.15-length(g)*1.1);a*=.90;
  float sh=clamp(.5-g.y*1.2+g.x*.5,0.,1.);
  vec3 ink=mix(vec3(.050,.056,.052),vec3(.225,.235,.220),sh);
  float w=clamp(lt/(rho*.85+.16),0.,1.);
  vec3 em=mix(vec3(.150,.300,.255),vec3(.66,.76,.66),clamp(w*.62+sh*.34,0.,1.));
  vec3 c=mix(ink,em,w*.86);
  vec3 add=vec3(.42,.60,.50)*lt*(.14+.42*D);
  o=vec4((c*a+add*(1.-a*.4)*D)*ed,a*ed);
}`

// The sparks, one point each: `k` is emerald or ink, how fresh, how dark the page is, how strong; `g` which way it flies.
const DOT_AT = `
uniform vec2 S;uniform float R;void main(){gl_Position=vec4(a.x/S.x*2.-1.,1.-a.y/S.y*2.,0.,1.);gl_PointSize=max(a.z*R*3.,2.);g=a.w;k=b;}`
const DOT = `
void main(){vec2 p=gl_PointCoord*2.-1.;float c=cos(g),s=sin(g);p=mat2(c,-s,s,c)*p;p.y*=2.6;float d=length(p);float core=smoothstep(.42,.22,d),ha=exp(-d*d*3.2)*.30;float a=(core+ha*k.x)*k.w;vec3 q=k.x>.5?mix(vec3(.184,.365,.314),vec3(.88,.91,.80),core*k.y*(.25+.75*k.z)):vec3(.07,.07,.065);o=vec4(q*a,a*mix(1.,.55,k.x*k.z));}`

const SEAL = `
uniform vec4 M;uniform vec3 X;uniform mat3 R;uniform float al;uniform float edge;uniform sampler2D Q;
float sq(float x){return x*x;}
const float HT=1.72;const float AR=1.2308;
float h3(vec3 p){p=fract(p*.3183+.1);p*=17.;return fract(p.x*p.y*p.z*(p.x+p.y+p.z));}
float n3(vec3 x){vec3 i=floor(x),f=fract(x);f=f*f*(3.-2.*f);return mix(mix(mix(h3(i),h3(i+vec3(1,0,0)),f.x),mix(h3(i+vec3(0,1,0)),h3(i+vec3(1,1,0)),f.x),f.y),mix(mix(h3(i+vec3(0,0,1)),h3(i+vec3(1,0,1)),f.x),mix(h3(i+vec3(0,1,1)),h3(i+vec3(1,1,1)),f.x),f.y),f.z);}
float f3(vec3 p){return n3(p)*.55+n3(p*2.1+3.)*.28+n3(p*4.3+7.)*.17;}
float body(vec3 q){
  float t=clamp(q.z/HT,0.,1.);
  float k=1.-.085*t;
  // one groove above the foot
  k-=.026*exp(-sq((t-.15)/.016));
  float r=mix(.030,.19,smoothstep(.45,1.,t));
  vec3 d=abs(q-vec3(0,0,HT*.5))-vec3(vec2(.5,.5*AR)*k,HT*.5)+r;
  return (length(max(d,0.))+min(max(d.x,max(d.y,d.z)),0.)-r)*.80;
}
float map(vec3 p){return body((p-X)*R);}
vec3 nor(vec3 q){vec2 e=vec2(.0025,-.0025);return normalize(e.xyy*body(q+e.xyy)+e.yyx*body(q+e.yyx)+e.yxy*body(q+e.yxy)+e.xxx*body(q+e.xxx));}
// The solid has no hollows: a ray that goes away from it faster than the shadow widens does not come back, so it need not be followed.
float shad(vec3 p,vec3 l){p=(p-X)*R;l=l*R;float t=.03,r=1.,b=9.,w=0.;for(int i=0;i<22;i++){float d=body(p+l*t);float q=.11*t+.012;r=min(r,.5+.5*d/q);if(r<0.||t>4.5||(d>q&&d-b>.11*w))break;b=d;w=clamp(d,.05,.32);t+=w;}r=max(r,0.);return r*r*(3.-2.*r);}
vec3 env(vec3 r){
  float up=r.z*.5+.5;vec3 c=mix(vec3(.80,.77,.70),vec3(.10,.105,.10),smoothstep(.22,.50,up));
  vec3 a=normalize(vec3(-.62,.10,.78)),x=normalize(cross(a,vec3(0,1,0))),y=cross(x,a);float f=dot(r,a);
  vec2 w=vec2(dot(r,x),dot(r,y))/max(f,.01);
  float box=smoothstep(.34,.27,abs(w.x))*smoothstep(.62,.53,abs(w.y))*step(0.,f);
  box*=.72+.28*smoothstep(.02,.035,abs(w.x));
  float strip=smoothstep(.05,.02,abs(dot(r,normalize(vec3(.86,-.30,.02)))-.90));
  return c+vec3(1.75,1.72,1.62)*box+vec3(.55,.62,.58)*strip;
}
void main(){
  vec2 p=vec2(v.x,1.-v.y)*S;vec3 P=vec3((p.x-M.x)/M.z,(M.y-p.y)/M.z,0.);
  vec3 E=vec3(1.0,-3.3,6.4),rd=normalize(P-E),L=normalize(vec3(-.55,.50,1.05));
  // bounding sphere of the seal
  vec3 bc=X+R*vec3(0,0,HT*.5);vec3 oc=E-bc;float bb=dot(oc,rd),bd=bb*bb-dot(oc,oc)+1.42;
  float t=1e3,mn=9.;bool hit=false;float tp=length(P-E);
  if(bd>0.){t=max(-bb-sqrt(bd),0.);vec3 lo=(E-X)*R,ld=rd*R;for(int i=0;i<56;i++){float d=body(lo+ld*t);if(d<.0015){hit=true;break;}mn=min(mn,d);t+=d;if(d>mn||t>tp+.4)break;}}
  float px=edge/M.z;
  vec3 pc=P-bc;float pb=dot(pc,L);float sh=1.,cd=9.;if(dot(pc,pc)-pb*pb<2.3&&pb<1.3&&(!hit||al<1.)){sh=shad(P+vec3(0,0,.004),L);cd=map(P);}
  float ds=((1.-sh)*.40+exp(-max(cd,0.)*7.)*.26)*al*smoothstep(0.,70.,S.y-p.y);
  vec4 paper=vec4(vec3(.055,.060,.055)*ds,ds);
  vec3 col=vec3(0.);float a=0.;
  if(hit||mn<px){
    vec3 x=E+rd*(hit?t:tp);vec3 q=(x-X)*R,nl=nor(q),n=R*nl,w=-rd;
    float nv=clamp(dot(n,w),0.,1.),df=clamp(dot(n,L),0.,1.);float s=shad(x+n*.015,L);
    vec3 wq=q*vec3(1.7,1.7,1.05)+vec3(2.);wq+=1.5*f3(q*1.5+5.);
    float ve=f3(wq);float cl=smoothstep(.50,.74,f3(q*vec3(1.3,1.3,2.2)+11.+ve));
    vec3 jade=mix(vec3(.007,.030,.023),vec3(.034,.112,.083),smoothstep(.25,.75,ve));
    jade=mix(jade,vec3(.110,.215,.160),cl*.40);
    jade=mix(jade,vec3(.010,.022,.018),smoothstep(.030,.0,abs(ve-.47))*.30);
    float th=clamp(map(x+L*.42-n*.05)/.42,0.,1.),ed=pow(1.-nv,2.2);
    vec3 c=jade*(.16+.95*df*s+.16*clamp(n.z*.5+.5,0.,1.))+jade*vec3(.80,1.25,1.02)*(th*.24+ed*.95);
    c+=vec3(.75,.71,.62)*jade*clamp(-n.z,0.,1.)*.6;
    vec3 rf=reflect(rd,n);float F=.045+.62*pow(1.-nv,5.);
    c+=env(rf)*F*mix(.55,1.,s);
    // inlaid dot: the mark that tells the front of a seal
    float dot_=smoothstep(.062,.052,length((q-vec3(0.,q.y,.62)).xz))*step(q.y,-.2);
    c=mix(c,vec3(.72,.62,.40)*(.35+.9*df*s)+env(rf)*.10,dot_);
    // the cut face, wet with red ink
    if(nl.z<-.55){
      vec2 uv=vec2(q.x+.5,.5-q.y/AR);float k=texture(Q,uv).a;float e=.012;
      vec2 g=vec2(texture(Q,uv+vec2(e,0)).a-texture(Q,uv-vec2(e,0)).a,texture(Q,uv+vec2(0,e)).a-texture(Q,uv-vec2(0,e)).a);
      vec3 nn=normalize(nl+vec3(-g.x,g.y,0.)*.55);vec3 wn=R*nn;float dd=clamp(dot(wn,normalize(vec3(-.45,-.55,.75))),0.,1.);
      vec3 red=vec3(.42,.034,.020)*(.35+1.0*dd);vec3 cut=vec3(.008,.013,.011)+vec3(.034,.004,.003)*(.4+dd);
      c=mix(cut,red,k);vec3 r2=reflect(rd,wn);c+=env(r2)*(.015+.10*k)*.55;
    }
    c=pow(clamp(c,0.,1.6)/(1.+.18*c),vec3(.4545));
    a=hit?1.:smoothstep(px,0.,mn);col=c;
  }
  a*=al;o=vec4(col*a+paper.rgb*(1.-a),a+paper.a*(1.-a));
}`

/** The shaders that fill a grid or the canvas. */
export const PASSES = { ink: NOISE + INK, adv: ADV, force: NOISE + FORCE, curl: CURL, div: DIV, pres: PRES, grad: GRAD, emit: NOISE + EMIT, smoke: SMOKE, seal: SEAL }
export const SPARK = { at: DOT_AT, dot: DOT }
export type PassName = keyof typeof PASSES

export type Vec4 = [number, number, number, number]
export type Dot = { x: number; y: number; vx: number; vy: number; sx: number; sy: number; tx: number; ty: number; z: number; l: number; d: number; em: boolean; f: number; g: number; into: boolean }

/** Where the stroke and the seal are on the canvas, in CSS px, y down: the canvas and its scale, the bar, how thick, the sheet's sides, the mark. */
export type Place = { W: number; H: number; R: number; T: number; B: Vec4; N: [number, number]; M: Vec4 }
/** One moment of it. The timeline (sumi-stage.ts) makes it, a painter draws it. */
export type Scene = Place & {
  t: number
  fill: Vec4
  wet: Vec4
  join: number[]
  glow: number
  power: number
  sweep: number
  wash: number
  dark: number
  emit: Vec4
  puff: Vec4
  smokeUntil: number
  dots: readonly Dot[]
  pose: { x: number; y: number; z: number; rx: number; ry: number; rz: number; sp: number; a: number }
}

/** A grid of the fluid, whatever holds it. */
export type Grid = { w: number; h: number }
export type Grids<G extends Grid> = { vel: [G, G]; dye: [G, G]; pr: [G, G]; curl: G; div: G }
export type Uniforms<G> = Record<string, number | readonly number[] | G>

/** The fluid's grids for this canvas: `speed` a coarse one, `smoke` a finer one. */
export function makeGrids<G extends Grid>({ W, H }: Place, make: (w: number, h: number) => G, coarser = 1): Grids<G> {
  const of = (px: number) => make(Math.max(1, Math.round(W / px)), Math.max(1, Math.round(H / px)))
  const g = Math.max(4, Math.sqrt((W * H) / 14000))
  const q = Math.max(1.5, Math.sqrt((W * H) / 130000)) * coarser
  return { vel: [of(g), of(g)], dye: [of(q), of(q)], pr: [of(g), of(g)], curl: of(g), div: of(g) }
}

/** Whether the seal is there to be seen. */
export const sealed = (s: Scene): boolean => s.pose.a > 0.003
export const sealUniforms = ({ M, pose: p }: Scene): { M: Vec4; X: number[]; R: number[]; al: number; edge: number } => {
  const [sa, ca, sb, cb, sc, cc] = [Math.sin(p.rx), Math.cos(p.rx), Math.sin(p.ry), Math.cos(p.ry), Math.sin(p.rz), Math.cos(p.rz)]
  // R = Rz * Rx * Ry, column-major, then the turn about the seal's own axis.
  const Q = [cc * cb - sc * sa * sb, sc * cb + cc * sa * sb, -ca * sb, -sc * ca, cc * ca, sa, cc * sb + sc * sa * cb, sc * sb - cc * sa * cb, ca * cb]
  const u = Math.cos(p.sp)
  const v = Math.sin(p.sp)
  return { M, X: [p.x, p.y, p.z], R: [0, 1, 2].map((i) => Q[i]! * u + Q[i + 3]! * v).concat([0, 1, 2].map((i) => -Q[i]! * v + Q[i + 3]! * u), Q.slice(6)), al: p.a, edge: 1.1 }
}
/** Where the seal's body is seen on the paper, and where that or its shadow is: boxes in CSS px, as left, top, right, bottom. */
export const sealBoxes = (s: Scene): { body: Vec4; all: Vec4 } => {
  const { M, X, R } = sealUniforms(s)
  const box = (points: number[][], by: number): Vec4 => {
    const [x, y] = [0, 1].map((i) => points.map((p) => p[i]!)) as [number[], number[]]
    return [M[0] + M[2] * (Math.min(...x) - by), M[1] - M[2] * (Math.max(...y) + by), M[0] + M[2] * (Math.max(...x) + by), M[1] - M[2] * (Math.min(...y) - by)]
  }
  const corners = [-0.5, 0.5].flatMap((x) => [-0.62, 0.62].flatMap((y) => [0, 1.72].map((z) => [0, 1, 2].map((i) => X[i]! + R[i]! * x + R[i + 3]! * y + R[i + 6]! * z))))
  // On to the paper: from the eye, and along the light.
  const [eye, light] = [[1, -3.3, 6.4], [-0.55, 0.5, 1.05]] as const
  const seen = corners.map((c) => [0, 1].map((i) => eye[i]! + ((c[i]! - eye[i]!) * eye[2]) / (eye[2] - c[2]!)))
  const shade = corners.map((c) => [0, 1].map((i) => c[i]! - (light[i]! * c[2]!) / light[2]))
  return { body: box(seen, 0.1), all: box([...seen, ...shade], 0.55) }
}

export const isSmoky = (s: Scene): boolean => s.t < s.smokeUntil

/** The smoke moves by `dt` seconds: the passes that do it, in order, each with the grid it fills. Read one, run it, read the next. */
export function* flow<G extends Grid>(s: Scene, f: Grids<G>, dt: number): Generator<[PassName, G, Uniforms<G>]> {
  const flip = (k: 'vel' | 'dye' | 'pr') => void f[k].reverse()
  const time = s.t / 1000
  const { T, B, puff } = s
  yield ['curl', f.curl, { V: f.vel[0] }]
  yield ['force', f.vel[1], { V: f.vel[0], Q: f.dye[0], C: f.curl, dt, time, lift: 1250, curl: 26, puff }]
  flip('vel')
  yield ['div', f.div, { V: f.vel[0] }]
  for (let i = 0; i < 14; i++) {
    yield ['pres', f.pr[1], { V: f.div, Q: f.pr[0] }]
    flip('pr')
  }
  yield ['grad', f.vel[1], { V: f.vel[0], Q: f.pr[0] }]
  flip('vel')
  yield ['adv', f.vel[1], { V: f.vel[0], Q: f.vel[0], dt, span: SPAN.speed, k: [1.5, 1.1, 0, 0] }]
  flip('vel')
  yield ['adv', f.dye[1], { V: f.vel[0], Q: f.dye[0], dt, span: SPAN.smoke, k: [s.emit[2] > 0 ? 0.6 : 1.5, 2.3, 0, 0] }]
  flip('dye')
  if (s.emit[2] <= 0 && s.puff[3] <= 0) return
  yield ['emit', f.dye[1], { Q: f.dye[0], B, T, E: s.emit, time, dt, puff }]
  flip('dye')
}

/** The rows, from the bottom in CSS px, that `emit` gives any smoke to: three times the spread of the plume, and the ring round the seal. */
export function bornIn({ T, B, H, emit, puff }: Scene): [number, number] {
  const from = emit[2] > 0 ? H - Math.max(B[1], B[3]) - 0.68 * T : H
  const to = emit[2] > 0 ? H - Math.min(B[1], B[3]) + 1.25 * T : 0
  return puff[3] > 0 ? [Math.min(from, puff[1] - puff[2] - 27), Math.max(to, puff[1] + puff[2] + 27)] : [from, to]
}
/** How far the stroke, its rough edge included, reaches from the middle of its line, and past its ends, in CSS px. */
export const EDGE = 9
export const bodyOf = ({ T, B }: Place, x: number): [number, number] => {
  const c = Math.min(1, Math.max(0, (x - B[0]) / Math.max(1, B[2] - B[0])))
  const y = B[1] + (B[3] - B[1]) * c - Math.sin(Math.PI * c) * T * 0.13
  return x < B[0] - T * 0.15 - EDGE || x > B[2] + T * 0.15 + EDGE ? [0, 0] : [y - T / 2 - EDGE, y + T / 2 + EDGE]
}

export const inkUniforms = (s: Scene): Uniforms<never> => ({ B: s.B, T: s.T, G: s.glow, P: s.power, W: s.wash, K: s.sweep, D: s.dark, time: s.t / 1000, F: s.fill, U: s.wet, J: s.join, N: s.N })
/** How much of the dusk's light the smoke takes: it goes before the smoke does. */
export const smokeDusk = (s: Scene): number => s.dark * Math.min(1, (s.smokeUntil - s.t) / 500)
/** How far from the stroke its glow and its halo reach, in CSS px. */
export const reach = (s: Scene): number => 70 + 150 * s.power

/** The sparks in the air, eight numbers each: x, y, size, way, then the four of `k`. */
export function sparks(s: Scene): Float32Array {
  const live = s.dots.filter((d) => d.l >= 0)
  const a = new Float32Array(live.length * 8)
  live.forEach((d, n) => {
    const u = d.l / d.d
    const al = d.into ? Math.min(1, u * 3) : Math.min(1, u * 12) * (1 - u) ** 1.2
    a.set([d.x, d.y, d.z * (d.into ? 1 - 0.4 * u : 1), d.g, d.em ? 1 : 0, 1 - u * 0.6, s.dark, al * (d.em ? 1 : 0.8)], n * 8)
  })
  return a
}

/** What a painter is to the stage. It has a canvas of its own (or more), and draws a scene on it when asked. */
export interface Painter {
  /** What it draws with, for the page to say. */
  readonly kind: 'webgl2' | 'webgl' | 'plain'
  readonly nodes: readonly HTMLCanvasElement[]
  /** Once it has drawn a first frame, and the next ones cost what a frame costs. */
  readonly first: Promise<void>
  /** The canvas has another size, or the smoke is to be forgotten. */
  size(p: Place): void
  forget(): void
  /** The seal's cut face, red on nothing. */
  face(draw: (w: number) => HTMLCanvasElement): void
  /** `dt`: seconds since the last one; `last`: nothing moves after it. False: this was not drawn, and it says when it can draw again. */
  draw(s: Scene, dt: number, last: boolean): boolean
  destroy(): void
}
/** Why a painter could not be had, or stopped: one word for the page. */
export class InkOff extends Error {}

/** The seal's face as the processor's painter takes it: cells across and down. */
export const FACE = [208, 256] as const
/** A frame's scene as it goes to that painter: no dots but what the sparks are drawn from. */
export type Frame = { s: Scene; sparks: Float32Array; dt: number; last: boolean }
