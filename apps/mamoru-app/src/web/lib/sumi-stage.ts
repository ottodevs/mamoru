// otto/mamoru#616: the ink stroke of the Security panel, its smoke and the jade seal (mock-up agreed with the product lead). Raw
// WebGL2, no library, in a chunk of its own that loads with the panel. One canvas over the panel's header: it draws only
// while something moves, and at rest the last frame stays. Without WebGL2 the constructor throws and the panel paints
// the same stroke in CSS.

const KANJI = 'M592 265V832C592 848 586 854 566 854C539 854 401 845 401 845V860C461 868 491 880 511 896C530 911 536 933 541 965C671 953 688 910 688 840V305C711 301 720 293 723 278ZM214 518 204 525C251 582 300 667 308 742C408 825 501 612 214 518ZM50 438 58 467H926C941 467 951 462 954 451C915 416 851 366 851 366L794 438ZM164 188V217H873V188ZM449 36V200H548V75C574 71 583 61 584 47ZM158 128C163 191 126 249 91 272C63 287 45 314 57 344C71 378 116 381 145 359C188 328 218 247 173 128ZM826 188C817 230 794 303 775 346L786 353C831 323 890 272 924 235C944 234 955 232 963 224L869 134L815 188Z'
const RATIO = 128 / 104

const NOISE = `
float h1(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
float vn(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h1(i),h1(i+vec2(1,0)),f.x),mix(h1(i+vec2(0,1)),h1(i+vec2(1,1)),f.x),f.y);}
float fbm(vec2 p){float a=.5,s=0.;for(int i=0;i<4;i++){s+=a*vn(p);p=mat2(1.6,1.2,-1.2,1.6)*p+7.3;a*=.5;}return s/.9375;}
`
const VS = `#version 300 es
in vec2 a;out vec2 v;void main(){v=a*.5+.5;gl_Position=vec4(a,0.,1.);}`

const HEAD = `#version 300 es
precision highp float;precision highp sampler2D;in vec2 v;out vec4 o;uniform vec2 S;
`
// S = canvas size in CSS px. Every shader works in CSS px, y down, except the fluid grid.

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
  float sx=clamp(s*4.-.5,0.,2.999);int ka=int(floor(sx));float wet=mix(U[ka],U[ka+1],smoothstep(.2,.8,fract(sx)));
  float j=k<3?J[k]:0.;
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
uniform sampler2D V,Q;uniform float dt;uniform vec4 k;void main(){vec2 c=v-dt*texture(V,v).xy/S;o=texture(Q,c)*exp(-dt*k);}`

// velocity: lift from the ink, a slow side drift, confinement so the smoke curls
const FORCE = `
uniform sampler2D V,Q,C;uniform vec2 e;uniform float dt,time,lift,curl,H;uniform vec4 puff;
void main(){
  vec2 u=texture(V,v).xy;vec2 q=texture(Q,v).xy;
  float l=abs(texture(C,v-vec2(e.x,0)).x),r=abs(texture(C,v+vec2(e.x,0)).x),b=abs(texture(C,v-vec2(0,e.y)).x),t=abs(texture(C,v+vec2(0,e.y)).x),c=texture(C,v).x;
  vec2 n=vec2(t-b,l-r);n/=length(n)+1e-3;
  u+=dt*curl*n*c*vec2(1.,1.);
  vec2 p=v*S;
  float m_=min(q.x+q.y,1.3);u.y+=dt*lift*(min(q.x,1.4)+q.y*.7)*(.55+.9*vn(vec2(p.x*.03,time*1.3)));
  vec2 w=vec2(fbm(p*.013+vec2(time*.7,-time*1.1)),fbm(p*.013+vec2(9.-time*.6,4.-time*.9)))-.5,w2=vec2(vn(p*.052+vec2(3.,-time*3.2)),vn(p*.052+vec2(17.,-time*2.8)))-.5;
  u+=dt*(w*vec2(2300.,1200.)+w2*vec2(1500.,1100.))*m_;
  if(puff.w>0.){vec2 d=(p-puff.xy);float m=length(d);u+=normalize(d+1e-3)*exp(-pow((m-puff.z)/16.,2.))*puff.w;}
  o=vec4(clamp(u,-900.,900.),0.,1.);
}`
const CURL = `
uniform sampler2D V;uniform vec2 e;void main(){o=vec4(.5*(texture(V,v+vec2(e.x,0)).y-texture(V,v-vec2(e.x,0)).y-texture(V,v+vec2(0,e.y)).x+texture(V,v-vec2(0,e.y)).x),0,0,1);}`
const DIV = `
uniform sampler2D V;uniform vec2 e;void main(){o=vec4(.5*(texture(V,v+vec2(e.x,0)).x-texture(V,v-vec2(e.x,0)).x+texture(V,v+vec2(0,e.y)).y-texture(V,v-vec2(0,e.y)).y),0,0,1);}`
const PRES = `
uniform sampler2D V,Q;uniform vec2 e;void main(){o=vec4((texture(Q,v+vec2(e.x,0)).x+texture(Q,v-vec2(e.x,0)).x+texture(Q,v+vec2(0,e.y)).x+texture(Q,v-vec2(0,e.y)).x-texture(V,v).x)*.25,0,0,1);}`
const GRAD = `
uniform sampler2D V,Q;uniform vec2 e;void main(){vec2 u=texture(V,v).xy-.5*vec2(texture(Q,v+vec2(e.x,0)).x-texture(Q,v-vec2(e.x,0)).x,texture(Q,v+vec2(0,e.y)).x-texture(Q,v-vec2(0,e.y)).x);o=vec4(u,0,1);}`

// smoke is born along the stroke (window E.xy of it), in uneven plumes
const EMIT = `
uniform vec4 B,E;uniform float T,time,dt;uniform vec4 puff;
void main(){
  vec2 p=vec2(v.x,1.-v.y)*S;float L=B.z-B.x,s=(p.x-B.x)/L,c=clamp(s,0.,1.);
  float yc=mix(B.y,B.w,c)-sin(3.1416*c)*T*.13;
  float m=exp(-pow((p.y-yc+T*.22)/(T*.30),2.))*smoothstep(E.x-.02,E.x+.03,s)*smoothstep(E.y+.02,E.y-.03,s);
  float pl=smoothstep(.36,.74,fbm(vec2(p.x*.050,p.y*.055+time*2.6)))*1.55+.10;
  float r=E.z*m*pl;
  float ring=puff.w>0.?exp(-pow((length((p-vec2(puff.x,S.y-puff.y))*vec2(1.,1.))-puff.z)/9.,2.))*fbm(p*.09)*1.5:0.;
  o=vec4(dt*(r*5.2+ring*puff.w*.012),dt*r*E.w*5.,0.,0.);
}`
const SMOKE = `
uniform sampler2D Q;uniform vec2 e;uniform float D;
void main(){
  vec2 q=texture(Q,v).xy;float l=texture(Q,v-vec2(e.x,0)).x,r=texture(Q,v+vec2(e.x,0)).x,b=texture(Q,v-vec2(0,e.y)).x,t=texture(Q,v+vec2(0,e.y)).x;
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

const PV = `#version 300 es
in vec4 a;in vec4 b;uniform vec2 S;uniform float R;out vec4 k;out float g;void main(){gl_Position=vec4(a.x/S.x*2.-1.,1.-a.y/S.y*2.,0.,1.);gl_PointSize=max(a.z*R*3.,2.);g=a.w;k=b;}`
const PF = `#version 300 es
precision highp float;in vec4 k;in float g;out vec4 o;void main(){vec2 p=gl_PointCoord*2.-1.;float c=cos(g),s=sin(g);p=mat2(c,-s,s,c)*p;p.y*=2.6;float d=length(p);float core=smoothstep(.42,.22,d),ha=exp(-d*d*3.2)*.30;float a=(core+ha*k.x)*k.w;vec3 q=k.x>.5?mix(vec3(.184,.365,.314),vec3(.88,.91,.80),core*k.y*(.25+.75*k.z)):vec3(.07,.07,.065);o=vec4(q*a,a*mix(1.,.55,k.x*k.z));}`

const SEAL = `
uniform vec4 M;uniform vec3 X;uniform mat3 R;uniform float al;uniform sampler2D Q;
const float HT=1.72;const float AR=1.2308;
float h3(vec3 p){p=fract(p*.3183+.1);p*=17.;return fract(p.x*p.y*p.z*(p.x+p.y+p.z));}
float n3(vec3 x){vec3 i=floor(x),f=fract(x);f=f*f*(3.-2.*f);return mix(mix(mix(h3(i),h3(i+vec3(1,0,0)),f.x),mix(h3(i+vec3(0,1,0)),h3(i+vec3(1,1,0)),f.x),f.y),mix(mix(h3(i+vec3(0,0,1)),h3(i+vec3(1,0,1)),f.x),mix(h3(i+vec3(0,1,1)),h3(i+vec3(1,1,1)),f.x),f.y),f.z);}
float f3(vec3 p){return n3(p)*.55+n3(p*2.1+3.)*.28+n3(p*4.3+7.)*.17;}
float body(vec3 q){
  float t=clamp(q.z/HT,0.,1.);
  float k=1.-.085*t;
  // one groove above the foot
  k-=.026*exp(-pow((t-.15)/.016,2.));
  float r=mix(.030,.19,smoothstep(.45,1.,t));
  vec3 d=abs(q-vec3(0,0,HT*.5))-vec3(vec2(.5,.5*AR)*k,HT*.5)+r;
  return (length(max(d,0.))+min(max(d.x,max(d.y,d.z)),0.)-r)*.80;
}
float map(vec3 p){return body((p-X)*R);}
vec3 nor(vec3 q){vec2 e=vec2(.0025,-.0025);return normalize(e.xyy*body(q+e.xyy)+e.yyx*body(q+e.yyx)+e.yxy*body(q+e.yxy)+e.xxx*body(q+e.xxx));}
float shad(vec3 p,vec3 l){p=(p-X)*R;l=l*R;float t=.03,r=1.;for(int i=0;i<22;i++){float d=body(p+l*t);r=min(r,.5+.5*d/(.11*t+.012));if(r<0.||t>4.5)break;t+=clamp(d,.05,.32);}r=max(r,0.);return r*r*(3.-2.*r);}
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
  float t=1e3,mn=1.;bool hit=false;float tp=length(P-E);
  if(bd>0.){t=max(-bb-sqrt(bd),0.);vec3 lo=(E-X)*R,ld=rd*R;for(int i=0;i<56;i++){float d=body(lo+ld*t);if(d<.0015){hit=true;break;}mn=min(mn,d);t+=d;if(t>tp+.4)break;}}
  float px=1.1/M.z;
  vec3 pc=P-bc;float pb=dot(pc,L);float sh=1.,cd=9.;if(dot(pc,pc)-pb*pb<2.3&&pb<1.3){sh=shad(P+vec3(0,0,.004),L);cd=map(P);}
  float ds=((1.-sh)*.40+exp(-max(cd,0.)*7.)*.26)*al*smoothstep(0.,70.,S.y-p.y);
  vec4 paper=vec4(vec3(.055,.060,.055)*ds,ds);
  vec3 col=vec3(0.);float a=0.;
  if(hit||mn<px){
    vec3 x=E+rd*t;if(!hit)x=E+rd*min(t,tp);vec3 q=(x-X)*R,nl=nor(q),n=R*nl,w=-rd;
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


const E = {
  lin: (t: number) => t,
  out: (t: number) => 1 - Math.pow(1 - t, 3.4),
  fall: (t: number) => t * t * t,
  soft: (t: number) => t * t * (3 - 2 * t),
}

type Vec4 = [number, number, number, number]
type Buf = { t: WebGLTexture; f: WebGLFramebuffer; w: number; h: number }
type Uniform = number | number[] | WebGLTexture | Buf
type Prog = { p: WebGLProgram; u: Record<string, [WebGLUniformLocation | null, number]> }
type Tween = { a: number; d: number; fn: (v: number) => void; ease: (t: number) => number; done?: (() => void) | undefined }
type Dot = { x: number; y: number; vx: number; vy: number; sx: number; sy: number; tx: number; ty: number; z: number; l: number; d: number; em: boolean; f: number; g: number; into: boolean }

/** What the panel does as the last step plays: the paper darkens, the stroke lights, the level changes name, the seal lands. */
export type SumiCues = { dusk?: () => void; ignite?: () => void; reveal?: () => void; stamp?: () => void }
/** Per step, done or not. The recovery screens also pour a part of one (0 to 1). */
export type Steps = readonly (boolean | number)[]

const isBuf = (v: Uniform): v is Buf => typeof v === 'object' && 't' in v && 'f' in v
const clamp1 = (v: number) => Math.max(-1, Math.min(1, v))

/** The seal's face, red on nothing: border, kanji and words. */
function mask(w: number): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = w
  c.height = Math.round(w * RATIO)
  const x = c.getContext('2d', { willReadFrequently: true })!
  const k = w / 104
  x.scale(k, k)
  x.fillStyle = x.strokeStyle = '#a8352b'
  x.lineWidth = 4.4
  x.beginPath()
  x.roundRect(4, 4, 96, 120, 8)
  x.stroke()
  x.save()
  x.translate(52 - 35.5, 9.5)
  x.scale(0.071, 0.071)
  x.fill(new Path2D(KANJI))
  x.restore()
  x.font = '15px "Noto Serif", "Noto Serif JP", Georgia, serif'
  x.textAlign = 'center'
  x.lineWidth = 0.35
  for (const [s, y] of [['Mamoru', 96], ['certified', 111.5]] as const) {
    x.fillText(s, 52, y)
    x.strokeText(s, 52, y)
  }
  return c
}

/** The mark the seal leaves on the paper, uneven as a hand prints it: `seed` picks the print, `lean` where it pressed. */
export function printSeal(out: HTMLCanvasElement, wcss: number, seed: number, lean: readonly [number, number] = [0.05, -0.04]): void {
  if (!wcss) return
  const R = Math.min(Math.max(window.devicePixelRatio || 1, 2), 3)
  const w = Math.round(wcss * R)
  const src = mask(w)
  const h = src.height
  const a = src.getContext('2d')!.getImageData(0, 0, w, h).data
  const o = new ImageData(w, h)
  const d = o.data
  const hs = (x: number, y: number) => {
    const s = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453
    return s - Math.floor(s)
  }
  const n = (x: number, y: number) => {
    const i = Math.floor(x)
    const j = Math.floor(y)
    let f = x - i
    let g = y - j
    f = f * f * (3 - 2 * f)
    g = g * g * (3 - 2 * g)
    return (hs(i, j) * (1 - f) + hs(i + 1, j) * f) * (1 - g) + (hs(i, j + 1) * (1 - f) + hs(i + 1, j + 1) * f) * g
  }
  const at = (x: number, y: number) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : a[((y | 0) * w + (x | 0)) * 4 + 3]! / 255)
  const k = 104 / w
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const u = x * k
      const v = y * k
      const j = ((n(u * 0.9, v * 0.9) - 0.5) * 1.3 * R) / 2
      const m = at(x + j, y - j * 0.7)
      if (m <= 0) continue
      const inn = (at(x + 3 * R, y) + at(x - 3 * R, y) + at(x, y + 3 * R) + at(x, y - 3 * R)) / 4
      const big = n(u * 0.045 + 3, v * 0.045) * 0.6 + n(u * 0.12, v * 0.12) * 0.4
      const fibre = n(u * 0.55, v * 1.5)
      const grain = n(u * 2.3, v * 2.3)
      const press = 0.8 + lean[0] * (u / 104 - 0.5) * 0.9 - lean[1] * (v / 128 - 0.5) * 0.9 + (big - 0.5) * 0.85
      let al = m * Math.min(1, Math.max(0.1, press + 0.16))
      const hole = Math.max(0, fibre * 0.55 + grain * 0.45 - (0.52 + press * 0.2)) * 5
      al *= 1 - Math.min(0.92, hole)
      const pool = (1 - inn) * 0.5 + (big - 0.4) * 0.5
      const i = (y * w + x) * 4
      d[i] = 178 - 38 * pool
      d[i + 1] = 58 - 24 * pool
      d[i + 2] = 46 - 18 * pool
      d[i + 3] = 255 * al
    }
  out.width = w
  out.height = h
  out.getContext('2d')!.putImageData(o, 0, 0)
}

export class SumiStage {
  private readonly gl: WebGL2RenderingContext
  private readonly canvas: HTMLCanvasElement
  private readonly box: HTMLElement
  private readonly markBox: HTMLElement
  private readonly markCanvas: HTMLCanvasElement | null
  private readonly on: SumiCues
  private P!: Record<'ink' | 'adv' | 'force' | 'curl' | 'div' | 'pres' | 'grad' | 'emit' | 'smoke' | 'seal' | 'dots', Prog>
  private quad!: WebGLVertexArrayObject
  private dv!: WebGLVertexArrayObject
  private db!: WebGLBuffer
  private faceTex!: WebGLTexture
  private fb: { vel: [Buf, Buf]; dye: [Buf, Buf]; pr: [Buf, Buf]; curl: Buf; div: Buf } | null = null
  private fill: Vec4 = [0, 0, 0, 0]
  private wet: Vec4 = [0, 0, 0, 0]
  private join = [0, 0, 0]
  private goal: Steps = [0, 0, 0, 0]
  private glow = 0
  private power = 0
  private sweep = 1.3
  private wash = 0
  private dark = 0
  private emit: Vec4 = [0, 1, 0, 1]
  private puff: Vec4 = [0, 0, 0, 0]
  private readonly pose = { x: 0, y: 0, z: 3, rx: 0, ry: 0, rz: 0, sp: 0, a: 0 }
  private aim: { rx: number; ry: number; z: number } | null = null
  private dots: Dot[] = []
  private tw: Tween[] = []
  private t = 0
  private last = 0
  private smokeUntil = -1
  private seed = 7
  private seen = true
  private clear = false
  private raf = 0
  private dead = false
  private W = 0
  private H = 0
  private R = 1
  private T = 34
  private B: Vec4 = [0, 0, 1, 1]
  private N: [number, number] = [0, 1]
  private M: Vec4 = [0, 0, 1, 1]
  private readonly ro: ResizeObserver
  private readonly io: IntersectionObserver
  private readonly vis = () => this.wake()
  private readonly lost = (e: Event) => {
    e.preventDefault()
    this.dead = true
  }
  private readonly back = () => {
    this.dead = false
    this.fb = null
    this.build()
    this.size()
    this.face()
    this.wake()
  }

  /** `canvas`: this stage's own, spent once it is destroyed. `bar`: the box the stroke runs across; `mark`: where the seal lands, printed on `markCanvas`. Throws without WebGL2. */
  constructor(o: { canvas: HTMLCanvasElement; bar: HTMLElement; mark: HTMLElement; markCanvas: HTMLCanvasElement | null; on?: SumiCues }) {
    this.canvas = o.canvas
    this.box = o.bar
    this.markBox = o.mark
    this.markCanvas = o.markCanvas
    this.on = o.on ?? {}
    const gl = this.canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, powerPreference: 'low-power' })
    if (!gl) throw new Error('no webgl2')
    this.gl = gl
    try {
      if (!(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'))) throw new Error('no float buffers')
      this.build()
      this.size()
      this.face()
    } catch (e) {
      this.drop()
      throw e
    }
    this.ro = new ResizeObserver(() => {
      this.size()
      this.wake()
    })
    this.ro.observe(this.canvas)
    this.io = new IntersectionObserver((e) => {
      this.seen = e[e.length - 1]!.isIntersecting
      this.wake()
    })
    this.io.observe(this.canvas)
    document.addEventListener('visibilitychange', this.vis)
    this.canvas.addEventListener('webglcontextlost', this.lost)
    this.canvas.addEventListener('webglcontextrestored', this.back)
  }

  destroy(): void {
    cancelAnimationFrame(this.raf)
    this.raf = 0
    this.dead = true
    this.ro.disconnect()
    this.io.disconnect()
    document.removeEventListener('visibilitychange', this.vis)
    this.canvas.removeEventListener('webglcontextlost', this.lost)
    this.canvas.removeEventListener('webglcontextrestored', this.back)
    this.drop()
  }

  /** Gives the graphics context back with all it holds: a browser keeps few of them, and frees them late. The canvas is spent. */
  private drop(): void {
    this.gl.getExtension('WEBGL_lose_context')?.loseContext()
  }

  // ---- GL plumbing ----------------------------------------------------------------------------------------------------

  private prog(vs: string, fs: string): Prog {
    const gl = this.gl
    const p = gl.createProgram()!
    for (const [t, s] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
      const h = gl.createShader(t)!
      gl.shaderSource(h, s)
      gl.compileShader(h)
      gl.attachShader(p, h)
      if (!gl.getShaderParameter(h, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(h) ?? 'shader')
    }
    gl.bindAttribLocation(p, 0, 'a')
    gl.bindAttribLocation(p, 1, 'b')
    gl.linkProgram(p)
    const u: Prog['u'] = {}
    const n = (gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) as number | null) ?? 0
    for (let i = 0; i < n; i++) {
      const a = gl.getActiveUniform(p, i)
      if (a) u[a.name] = [gl.getUniformLocation(p, a.name), a.type]
    }
    return { p, u }
  }

  private build(): void {
    const gl = this.gl
    const f = (s: string, noise = false) => this.prog(VS, HEAD + (noise ? NOISE : '') + s)
    this.P = { ink: f(INK, true), adv: f(ADV), force: f(FORCE, true), curl: f(CURL), div: f(DIV), pres: f(PRES), grad: f(GRAD), emit: f(EMIT, true), smoke: f(SMOKE), seal: f(SEAL), dots: this.prog(PV, PF) }
    this.quad = gl.createVertexArray()!
    gl.bindVertexArray(this.quad)
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer())
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0)
    this.dv = gl.createVertexArray()!
    gl.bindVertexArray(this.dv)
    this.db = gl.createBuffer()!
    gl.bindBuffer(gl.ARRAY_BUFFER, this.db)
    gl.enableVertexAttribArray(0)
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, 0)
    gl.enableVertexAttribArray(1)
    gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, 16)
    this.faceTex = gl.createTexture()!
  }

  private tex(w: number, h: number): Buf {
    const gl = this.gl
    const t = gl.createTexture()!
    const f = gl.createFramebuffer()!
    gl.bindTexture(gl.TEXTURE_2D, t)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, w, h, 0, gl.RGBA, gl.HALF_FLOAT, null)
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]] as const) gl.texParameteri(gl.TEXTURE_2D, k, v)
    gl.bindFramebuffer(gl.FRAMEBUFFER, f)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    return { t, f, w, h }
  }

  private size(): void {
    const c = this.canvas
    const W = c.clientWidth
    const H = c.clientHeight
    const parent = c.offsetParent as HTMLElement | null
    if (!W || !H || !parent) return
    // Offsets, not rects: the panel may be scaled for a moment when this runs.
    const at = (el: HTMLElement) => {
      let x = 0
      let y = 0
      let e: HTMLElement | null = el
      while (e && e !== parent) {
        x += e.offsetLeft
        y += e.offsetTop
        e = e.offsetParent as HTMLElement | null
      }
      return { x: x - c.offsetLeft, y: y - c.offsetTop, w: el.offsetWidth, h: el.offsetHeight }
    }
    const b = at(this.box)
    const m = at(this.markBox)
    const r = Math.min(Math.max(window.devicePixelRatio || 1, 1.5), 2)
    const T = parseFloat(getComputedStyle(this.box).getPropertyValue('--thick')) || 34
    this.B = [b.x, b.y + b.h - T / 2, b.x + b.w, b.y + T / 2]
    this.T = T
    this.N = [-c.offsetLeft, -c.offsetLeft + parent.clientWidth]
    this.M = [m.x + m.w / 2, m.y + m.h / 2, m.w, m.h]
    if (this.W === W && this.H === H && this.R === r && this.fb) return
    this.W = W
    this.H = H
    this.R = r
    c.width = Math.round(W * r)
    c.height = Math.round(H * r)
    const gl = this.gl
    if (this.fb)
      for (const f of Object.values(this.fb).flat()) {
        gl.deleteTexture(f.t)
        gl.deleteFramebuffer(f.f)
      }
    const g = Math.max(4, Math.sqrt((W * H) / 14000))
    const vw = Math.round(W / g)
    const vh = Math.round(H / g)
    const q = Math.max(1.5, Math.sqrt((W * H) / 130000))
    const dw = Math.round(W / q)
    const dh = Math.round(H / q)
    this.fb = { vel: [this.tex(vw, vh), this.tex(vw, vh)], dye: [this.tex(dw, dh), this.tex(dw, dh)], pr: [this.tex(vw, vh), this.tex(vw, vh)], curl: this.tex(vw, vh), div: this.tex(vw, vh) }
  }

  private pass(pr: Prog, to: Buf | null, U: Record<string, Uniform>, blend?: 'add' | 'over'): void {
    const gl = this.gl
    gl.useProgram(pr.p)
    gl.bindFramebuffer(gl.FRAMEBUFFER, to ? to.f : null)
    gl.viewport(0, 0, to ? to.w : this.canvas.width, to ? to.h : this.canvas.height)
    if (blend) {
      gl.enable(gl.BLEND)
      gl.blendFunc(gl.ONE, blend === 'add' ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA)
    } else gl.disable(gl.BLEND)
    let unit = 0
    for (const [k, v] of Object.entries({ ...U, S: [this.W, this.H] } as Record<string, Uniform>)) {
      const s = pr.u[k]
      if (!s) continue
      const [l, t] = s
      if (t === gl.FLOAT) gl.uniform1f(l, v as number)
      else if (t === gl.FLOAT_VEC2) gl.uniform2fv(l, v as number[])
      else if (t === gl.FLOAT_VEC3) gl.uniform3fv(l, v as number[])
      else if (t === gl.FLOAT_VEC4) gl.uniform4fv(l, v as number[])
      else if (t === gl.FLOAT_MAT3) gl.uniformMatrix3fv(l, false, v as number[])
      else {
        gl.activeTexture(gl.TEXTURE0 + unit)
        gl.bindTexture(gl.TEXTURE_2D, isBuf(v) ? v.t : (v as WebGLTexture))
        gl.uniform1i(l, unit++)
      }
    }
  }

  private tri(): void {
    this.gl.bindVertexArray(this.quad)
    this.gl.drawArrays(this.gl.TRIANGLES, 0, 3)
  }

  /** The seal's cut face; again once the serif is loaded. */
  face(): void {
    const gl = this.gl
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, this.faceTex)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, mask(416))
    gl.generateMipmap(gl.TEXTURE_2D)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  }

  private stampInk(lean: readonly [number, number]): void {
    if (this.markCanvas) printSeal(this.markCanvas, this.M[2], ++this.seed, lean)
  }

  // ---- timeline -------------------------------------------------------------------------------------------------------

  private tween(wait: number, dur: number, fn: (v: number) => void, ease: (t: number) => number = E.out, done?: () => void): void {
    this.tw.push({ a: this.t + wait, d: dur, fn, ease, done })
  }
  private at(wait: number, fn: () => void): void {
    this.tween(wait, 0, () => {}, E.out, fn)
  }
  private cut(): void {
    this.tw = []
    this.aim = null
    this.power = 0
    this.sweep = 1.3
    this.dark = 0
    this.emit[2] = 0
    this.puff[3] = 0
    this.pose.a = 0
    this.pose.sp = 0
  }
  /** Two steps done side by side read as one stroke. */
  private joins(ms: number): void {
    for (let i = 0; i < 3; i++) {
      const to = this.goal[i] && this.goal[i + 1] ? 1 : 0
      const from = this.join[i]!
      if (from === to) continue
      if (ms) this.tween(ms, 320, (v) => void (this.join[i] = from + (to - from) * v))
      else this.join[i] = to
    }
  }

  /** The state as it stays, with no motion. `wash`: a recovery waits, so the ink is thinned with water. */
  settle(done: Steps, { glow = false, wash = false }: { glow?: boolean; wash?: boolean } = {}): void {
    this.cut()
    this.goal = done.slice()
    this.fill = done.map(Number) as Vec4
    this.wet = this.fill.map((f) => f * 0.12) as Vec4
    this.joins(0)
    this.glow = glow ? 1 : 0
    this.wash = wash ? 1 : 0
    this.dots = []
    this.clear = true
    this.smokeUntil = -1
    this.wake()
  }

  /** A step taken back: its ink runs out. */
  undo(done: Steps): void {
    this.cut()
    this.goal = done.slice()
    const f = this.fill.slice()
    const g = this.glow
    this.tween(0, 260, (v) => {
      for (let i = 0; i < 4; i++) if (!done[i]) this.fill[i] = f[i]! * (1 - v)
      this.glow = g * (1 - v)
    })
    this.joins(1)
    this.wake()
  }

  /** Ink only, no charge: each segment runs to its level, a part of one for a part of a wait. `stagger`: one after another. */
  pour(goal: Steps, { ms = 560, stagger = 0 }: { ms?: number; stagger?: number } = {}): void {
    this.cut()
    this.goal = goal.slice()
    const from = this.fill.slice()
    goal.forEach((raw, i) => {
      const g = Number(raw)
      const f = from[i]!
      if (g === f) return
      const wait = i * stagger
      this.tween(wait, ms, (v) => {
        this.fill[i] = f + (g - f) * v
        if (g > f) this.wet[i] = 1
      })
      if (g > f) this.tween(wait + ms, 1300, (v) => void (this.wet[i] = 1 - 0.88 * v), E.soft)
    })
    this.joins(200 + 3 * stagger)
    this.wake()
  }

  private run(i: number, ms: number): void {
    this.tween(0, ms, (v) => {
      this.fill[i] = v
      this.wet[i] = 1
    })
    this.tween(ms, 1500, (v) => void (this.wet[i] = 1 - 0.88 * v), E.soft)
  }
  private smoke(wait: number, ms: number, from: number, to: number, rate: number, light: number): void {
    this.at(wait, () => {
      this.emit = [from, to, rate, light]
      this.smokeUntil = this.t + ms + 2600
    })
    this.tween(wait + ms * 0.45, ms * 0.55, (v) => void (this.emit[2] = rate * (1 - v)), E.lin)
  }

  /** One step done (`i`, now `n` of four): its segment fills and lets out smoke, more with each step. */
  charge(i: number, n: number, done: Steps): void {
    this.cut()
    this.goal = done.slice()
    done.forEach((d, k) => {
      if (d && k !== i) this.fill[k] = 1
    })
    this.wash = 0
    const k = n >= 3 ? 1.25 : n === 2 ? 0.72 : 0.5
    this.fill[i] = 0
    this.run(i, 460)
    this.joins(300)
    this.tween(260, 110, (v) => void (this.power = 0.66 * k * v))
    this.tween(420, 1050, (v) => void (this.power = 0.66 * k * (1 - v)), E.soft)
    this.smoke(200, 460 + 240 * k, i / 4 + 0.015, (i + 1) / 4 - 0.015, 0.95 * k, 0.75)
    this.at(280, () => this.spawn(Math.round(6 + 22 * k), i / 4, (i + 1) / 4, 0.55 + 0.35 * k))
    this.wake()
  }

  /** The last step: it draws breath, lights, lets the smoke go, and the seal comes down. */
  full(i: number): void {
    this.cut()
    this.goal = [1, 1, 1, 1]
    for (let k = 0; k < 4; k++) if (k !== i) this.fill[k] = 1
    this.wash = 0
    this.glow = 0
    this.fill[i] = 0
    this.run(i, 520)
    this.joins(420)
    this.at(120, () => this.on.dusk?.())
    this.tween(120, 760, (v) => void (this.dark = v), E.soft)
    this.at(230, () => this.inhale(64))
    this.sweep = -0.2
    this.at(880, () => {
      this.on.ignite?.()
      this.glow = 1
      this.wet = [0.9, 0.9, 0.9, 0.9]
    })
    this.tween(880, 520, (v) => void (this.sweep = -0.1 + 1.4 * v), E.soft)
    this.tween(880, 90, (v) => void (this.power = v))
    this.tween(1300, 1500, (v) => void (this.power = 1 - v), E.soft)
    this.tween(1500, 1300, (v) => void this.wet.fill(0.9 - 0.75 * v), E.soft)
    this.smoke(900, 1150, 0, 1, 1, 1)
    for (const [w, n, s] of [[930, 46, 1], [1080, 40, 1.15], [1300, 26, 0.8]] as const) this.at(w, () => this.spawn(n, 0, 1, s))
    this.at(1260, () => this.on.reveal?.())
    this.tween(1900, 800, (v) => void (this.dark = 1 - v), E.soft)
    this.at(2300, () => this.seal(true))
    this.wake()
  }

  private spawn(n: number, a: number, b: number, k: number): void {
    const [x0, y0, x1, y1] = this.B
    for (let i = 0; i < n; i++) {
      const s = a + (b - a) * Math.random()
      this.dots.push({ x: x0 + (x1 - x0) * s, y: y0 + (y1 - y0) * s - this.T * (0.1 + Math.random() * 0.35), vx: (Math.random() - 0.5) * 46 * k, vy: -(50 + Math.random() ** 2 * 230) * k, sx: 0, sy: 0, tx: 0, ty: 0, z: 0.7 + Math.random() ** 3 * 2.3, l: 0, d: 0.7 + Math.random() * 1.3, em: Math.random() < 0.58, f: Math.random() * 9, g: 0, into: false })
    }
  }
  private inhale(n: number): void {
    const [x0, y0, x1, y1] = this.B
    for (let i = 0; i < n; i++) {
      const s = Math.random()
      const r = 40 + Math.random() * 110
      const an = -Math.PI * (0.08 + 0.84 * Math.random())
      const tx = x0 + (x1 - x0) * s
      const ty = y0 + (y1 - y0) * s
      const sx = tx + Math.cos(an) * r
      const sy = ty + Math.sin(an) * r
      this.dots.push({ x: sx, y: sy, vx: 0, vy: 0, sx, sy, tx, ty, z: 0.8 + Math.random() * 1.5, l: -Math.random() * 0.22, d: 0.44, em: i % 3 > 0, f: 0, g: 0, into: true })
    }
    this.wake()
  }

  /** The seal comes down on its mark. `first`: from above, slow enough to be read; again, at once. */
  seal(first: boolean, lean: readonly [number, number] = [0, 0]): void {
    const p = this.pose
    const tw = -0.055
    const held = p.a > 0.5
    const z0 = held ? p.z : 2.7
    const drop = held ? 150 : first ? 460 : 320
    const s = held ? { x: p.x, y: p.y, rx: p.rx, ry: p.ry, a: p.a } : { x: 0.1, y: 0.55, rx: 0.3, ry: -0.22, a: p.a }
    this.aim = null
    if (!held) p.sp = 0
    this.tween(0, 140, (v) => void (p.a = Math.max(s.a, v)), E.lin)
    this.tween(
      0,
      drop,
      (v) => {
        const q = E.soft(v)
        p.z = z0 * (1 - E.fall(v))
        p.x = s.x * (1 - q)
        p.y = s.y * (1 - q)
        p.rx = s.rx * (1 - q)
        p.ry = s.ry * (1 - q)
        p.rz = tw * q + 0.1 * (1 - q)
      },
      E.lin,
    )
    this.at(drop, () => {
      this.stampInk(lean)
      this.on.stamp?.()
      this.puff = [this.M[0], this.H - this.M[1], this.M[2] * 0.62, 150]
      this.smokeUntil = Math.max(this.smokeUntil, this.t + 1500)
      this.tween(0, 130, (v) => {
        this.puff[3] = 150 * (1 - v)
        this.puff[2] = this.M[2] * (0.62 + 0.22 * v)
      })
    })
    // Held under pressure, a small roll of the hand.
    this.tween(
      drop,
      300,
      (v) => {
        const r = Math.sin(v * Math.PI)
        p.rx = -0.028 * r
        p.ry = 0.022 * r
        p.z = 0.004 * r
      },
      E.lin,
    )
    const up = drop + 310
    // It peels off, turns to show its cut face, and goes.
    this.tween(
      up,
      620,
      (v) => {
        p.z = 1.62 * v
        p.rx = -1.98 * E.soft(v)
        p.sp = Math.PI * E.soft(Math.min(1, v * 1.12))
        p.y = -0.42 * v
        p.x = -0.1 * v
        p.rz = tw + 0.1 * v
      },
      E.soft,
    )
    this.tween(
      up + 620,
      420,
      (v) => {
        p.z = 1.62 + 0.05 * v
        p.rx = -1.98 - 0.05 * v
        p.ry = 0.1 * v
      },
      E.lin,
    )
    this.tween(
      up + 1040,
      380,
      (v) => {
        p.y = -0.42 + 1.7 * v
        p.z = 1.67 + 0.9 * v
        p.rx = -2.03 + 0.5 * v
        p.a = 1 - E.soft(Math.max(0, v * 1.5 - 0.5))
      },
      E.fall,
    )
    this.at(up + 1430, () => {
      p.a = 0
      p.sp = 0
    })
    this.wake()
  }

  /** Held in the hand over its mark: it leans with the pointer (`lean`, -1 to 1 each way) and lands on `release`. */
  hold(): void {
    const p = this.pose
    this.tw = []
    this.puff[3] = 0
    if (p.a < 0.5) Object.assign(p, { x: 0.05, y: 0.35, z: 1.5, rx: 0.2, ry: -0.1, rz: 0, sp: 0 })
    this.aim = { rx: 0.1, ry: -0.06, z: 0.62 }
    this.tween(0, 130, (v) => void (p.a = Math.max(p.a, v)), E.lin)
    this.wake()
  }
  lean(x: number, y: number): void {
    if (!this.aim) return
    const [a, b] = [clamp1(x), clamp1(y)]
    this.aim = { ry: a * 0.62, rx: b * 0.62, z: 0.62 + 0.25 * Math.hypot(a, b) }
    this.wake()
  }
  release(): void {
    if (this.aim) this.seal(false, [this.aim.ry / 0.62, -this.aim.rx / 0.62])
  }

  // ---- frame ----------------------------------------------------------------------------------------------------------

  private get busy(): boolean {
    return this.tw.length > 0 || this.dots.length > 0 || this.t < this.smokeUntil || !!this.aim
  }
  private wake(): void {
    if (this.raf || this.dead) return
    this.last = 0
    this.raf = requestAnimationFrame((n) => this.loop(n))
  }
  private loop(now: number): void {
    this.raf = 0
    if (this.dead || !this.fb || document.hidden || !this.seen) return
    // The timeline keeps the clock (the panel moves with it), the smoke its small steps, whatever the frame rate.
    const dt = this.last ? Math.min((now - this.last) / 1000, 0.25) : 1 / 60
    this.last = now
    this.step(dt)
    this.draw(Math.min(dt, 1 / 24))
    if (this.busy && !this.raf) this.raf = requestAnimationFrame((n) => this.loop(n))
  }
  private step(dt: number): void {
    this.t += dt * 1000
    const run = this.tw
    this.tw = []
    const live: Tween[] = []
    for (const w of run) {
      if (this.t < w.a) {
        live.push(w)
        continue
      }
      const v = w.d ? Math.min(1, (this.t - w.a) / w.d) : 1
      w.fn(w.ease(v))
      if (v < 1) live.push(w)
      else w.done?.()
    }
    this.tw = live.concat(this.tw)
    if (this.aim) {
      const p = this.pose
      const k = 1 - Math.exp(-dt * 13)
      for (const a of ['rx', 'ry', 'z'] as const) p[a] += (this.aim[a] - p[a]) * k
      p.x -= p.x * k
      p.y -= p.y * k
      p.rz += (-0.055 - p.rz) * k
    }
    for (const d of this.dots) {
      d.l += dt
      if (d.l < 0) continue
      const ox = d.x
      const oy = d.y
      if (d.into) {
        const u = Math.min(1, d.l / d.d)
        const e = u * u * u
        d.x = d.sx + (d.tx - d.sx) * e + Math.sin(u * 3) * 7 * (1 - u)
        d.y = d.sy + (d.ty - d.sy) * e
      } else {
        d.vx += (Math.sin(d.y * 0.045 + d.f + this.t * 0.0016) * 95 - d.vx * 0.9) * dt
        d.vy += (-26 - d.vy * 1.15) * dt
        d.x += d.vx * dt
        d.y += d.vy * dt
      }
      d.g = Math.atan2(d.y - oy, d.x - ox)
    }
    this.dots = this.dots.filter((d) => d.l < d.d)
  }
  private fluid(dt: number): void {
    const f = this.fb!
    const P = this.P
    const sw = (k: 'vel' | 'dye' | 'pr') => void f[k].reverse()
    const ev = [1 / f.vel[0].w, 1 / f.vel[0].h]
    const time = this.t / 1000
    this.pass(P.curl, f.curl, { V: f.vel[0], e: ev })
    this.tri()
    this.pass(P.force, f.vel[1], { V: f.vel[0], Q: f.dye[0], C: f.curl, e: ev, dt, time, lift: 1250, curl: 26, puff: this.puff })
    this.tri()
    sw('vel')
    this.pass(P.div, f.div, { V: f.vel[0], e: ev })
    this.tri()
    for (let i = 0; i < 14; i++) {
      this.pass(P.pres, f.pr[1], { V: f.div, Q: f.pr[0], e: ev })
      this.tri()
      sw('pr')
    }
    this.pass(P.grad, f.vel[1], { V: f.vel[0], Q: f.pr[0], e: ev })
    this.tri()
    sw('vel')
    this.pass(P.adv, f.vel[1], { V: f.vel[0], Q: f.vel[0], dt, k: [1.5, 1.1, 0, 0] })
    this.tri()
    sw('vel')
    this.pass(P.adv, f.dye[1], { V: f.vel[0], Q: f.dye[0], dt, k: [this.emit[2] > 0 ? 0.6 : 1.5, 2.3, 0, 0] })
    this.tri()
    sw('dye')
    if (this.emit[2] > 0 || this.puff[3] > 0) {
      this.pass(P.emit, f.dye[0], { B: this.B, T: this.T, E: this.emit, time, dt, puff: this.puff }, 'add')
      this.tri()
    }
  }
  private draw(dt: number): void {
    const gl = this.gl
    const f = this.fb!
    const time = this.t / 1000
    if (this.clear) {
      this.clear = false
      for (const x of [...f.vel, ...f.dye, ...f.pr]) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, x.f)
        gl.clearColor(0, 0, 0, 0)
        gl.clear(gl.COLOR_BUFFER_BIT)
      }
    }
    const smoky = this.t < this.smokeUntil
    if (smoky) this.fluid(dt)
    gl.bindFramebuffer(gl.FRAMEBUFFER, null)
    gl.viewport(0, 0, this.canvas.width, this.canvas.height)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    const cut = (x: number, y: number, w: number, h: number) => {
      gl.enable(gl.SCISSOR_TEST)
      gl.scissor(Math.max(0, Math.floor(x * this.R)), Math.max(0, Math.floor((this.H - y - h) * this.R)), Math.ceil(w * this.R), Math.ceil(h * this.R))
    }
    const [x0, y0, x1, y1] = this.B
    const m = 70 + 150 * this.power
    cut(x0 - m, y1 - this.T - m, x1 - x0 + 2 * m, y0 - y1 + 2 * this.T + 2 * m)
    this.pass(this.P.ink, null, { B: this.B, T: this.T, G: this.glow, P: this.power, W: this.wash, K: this.sweep, D: this.dark, time, F: this.fill, U: this.wet, J: this.join, N: this.N }, 'over')
    this.tri()
    gl.disable(gl.SCISSOR_TEST)
    if (smoky) {
      const l = Math.min(1, (this.smokeUntil - this.t) / 500)
      this.pass(this.P.smoke, null, { Q: f.dye[0], e: [1 / f.dye[0].w, 1 / f.dye[0].h], D: this.dark * l }, 'over')
      this.tri()
    }
    if (this.dots.length) {
      const a = new Float32Array(this.dots.length * 8)
      let n = 0
      for (const d of this.dots) {
        if (d.l < 0) continue
        const u = d.l / d.d
        const al = d.into ? Math.min(1, u * 3) : Math.min(1, u * 12) * (1 - u) ** 1.2
        a.set([d.x, d.y, d.z * (d.into ? 1 - 0.4 * u : 1), d.g, d.em ? 1 : 0, 1 - u * 0.6, this.dark, al * (d.em ? 1 : 0.8)], n++ * 8)
      }
      this.pass(this.P.dots, null, { R: this.R }, 'over')
      gl.bindVertexArray(this.dv)
      gl.bindBuffer(gl.ARRAY_BUFFER, this.db)
      gl.bufferData(gl.ARRAY_BUFFER, a, gl.DYNAMIC_DRAW)
      gl.drawArrays(gl.POINTS, 0, n)
    }
    const p = this.pose
    if (p.a > 0.003) {
      const w = this.M[2]
      cut(this.M[0] - w * 2.4, this.M[1] - w * 4.2, w * 4.6, w * 7.2)
      const [sa, ca, sb, cb, sc, cc] = [Math.sin(p.rx), Math.cos(p.rx), Math.sin(p.ry), Math.cos(p.ry), Math.sin(p.rz), Math.cos(p.rz)]
      // R = Rz * Rx * Ry, column-major, then the turn about the seal's own axis.
      const Q = [cc * cb - sc * sa * sb, sc * cb + cc * sa * sb, -ca * sb, -sc * ca, cc * ca, sa, cc * sb + sc * sa * cb, sc * sb - cc * sa * cb, ca * cb]
      const u = Math.cos(p.sp)
      const v = Math.sin(p.sp)
      const R = [0, 1, 2].map((i) => Q[i]! * u + Q[i + 3]! * v).concat([0, 1, 2].map((i) => -Q[i]! * v + Q[i + 3]! * u), Q.slice(6))
      this.pass(this.P.seal, null, { M: this.M, X: [p.x, p.y, p.z], R, al: p.a, Q: this.faceTex }, 'over')
      this.tri()
      gl.disable(gl.SCISSOR_TEST)
    }
  }
}
