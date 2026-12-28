// What an OpenXR headset says about eye tracking: extensions, rate, age of samples. For trying another headset.
// gcc -O2 -Ishim/include tools/gaze_probe.c -o gaze_probe -ldl -lm; it needs SteamVR, and somebody wearing it.   gaze_probe [seconds]
#define XR_NO_PROTOTYPES
#include <openxr/openxr.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <dlfcn.h>
#include <time.h>
#include <unistd.h>
#include <math.h>
typedef XrResult (*PFN_xrConvertTimespecTimeToTimeKHR)(XrInstance,const struct timespec*,XrTime*);
static PFN_xrGetInstanceProcAddr gpa; static XrInstance I;
#define F(n) PFN_##n n; { XrResult r_=gpa(I,#n,(PFN_xrVoidFunction*)&n); if(r_) printf("no %s %d\n",#n,r_); }
#define C(x) { XrResult r=(x); printf("%s -> %d\n",#x,r); if(r<0) return 1; }
static XrPath P(const char*s){PFN_xrStringToPath f;gpa(I,"xrStringToPath",(PFN_xrVoidFunction*)&f);XrPath p=0;XrResult r=f(I,s,&p);if(r)printf("path %s %d\n",s,r);return p;}
int main(int c,char**v){ setvbuf(stdout,0,_IOLBF,0);
 int secs=c>1?atoi(v[1]):10;
 void*h=dlopen("/opt/steamvr/bin/linuxarm64/libopenxr_loader.so",RTLD_NOW); if(!h){puts(dlerror());return 1;}
 gpa=dlsym(h,"xrGetInstanceProcAddr");
 PFN_xrCreateInstance ci; PFN_xrEnumerateInstanceExtensionProperties en; gpa(0,"xrCreateInstance",(void*)&ci); gpa(0,"xrEnumerateInstanceExtensionProperties",(void*)&en);
 uint32_t n=0; C(en(0,0,&n,0)); XrExtensionProperties*e=calloc(n,sizeof*e); for(uint32_t i=0;i<n;i++)e[i].type=XR_TYPE_EXTENSION_PROPERTIES; en(0,n,&n,e);
 printf("extensions %u:",n); for(uint32_t i=0;i<n;i++)printf(" %s:%u",e[i].extensionName,e[i].extensionVersion); puts("");
 const char*x[]={"XR_EXT_eye_gaze_interaction","XR_MND_headless","XR_KHR_convert_timespec_time"};
 XrInstanceCreateInfo ic={XR_TYPE_INSTANCE_CREATE_INFO}; strcpy(ic.applicationInfo.applicationName,"gaze probe"); ic.applicationInfo.apiVersion=XR_MAKE_VERSION(1,0,34); ic.enabledExtensionCount=3; ic.enabledExtensionNames=x;
 C(ci(&ic,&I));
 F(xrGetInstanceProperties)F(xrGetSystem)F(xrGetSystemProperties)F(xrCreateSession)F(xrCreateActionSet)F(xrCreateAction)F(xrSuggestInteractionProfileBindings)F(xrAttachSessionActionSets)F(xrCreateActionSpace)F(xrCreateReferenceSpace)F(xrPollEvent)F(xrBeginSession)F(xrSyncActions)F(xrLocateSpace)F(xrGetActionStatePose)F(xrEndSession)F(xrRequestExitSession)F(xrDestroySession)F(xrDestroyInstance)
 F(xrEnumerateViewConfigurationViews)
 PFN_xrVoidFunction conv; gpa(I,"xrConvertTimespecTimeToTimeKHR",&conv);
 XrInstanceProperties ip={XR_TYPE_INSTANCE_PROPERTIES}; xrGetInstanceProperties(I,&ip); printf("runtime %s %u.%u.%u\n",ip.runtimeName,XR_VERSION_MAJOR(ip.runtimeVersion),XR_VERSION_MINOR(ip.runtimeVersion),XR_VERSION_PATCH(ip.runtimeVersion));
 XrSystemGetInfo sg={XR_TYPE_SYSTEM_GET_INFO,0,XR_FORM_FACTOR_HEAD_MOUNTED_DISPLAY}; XrSystemId S; C(xrGetSystem(I,&sg,&S));
 XrSystemEyeGazeInteractionPropertiesEXT eg={XR_TYPE_SYSTEM_EYE_GAZE_INTERACTION_PROPERTIES_EXT}; XrSystemProperties sp={XR_TYPE_SYSTEM_PROPERTIES,&eg}; C(xrGetSystemProperties(I,S,&sp));
 printf("SYSTEM %s supportsEyeGazeInteraction=%d maxLayers=%u maxSwap=%ux%u\n",sp.systemName,eg.supportsEyeGazeInteraction,sp.graphicsProperties.maxLayerCount,sp.graphicsProperties.maxSwapchainImageWidth,sp.graphicsProperties.maxSwapchainImageHeight);
 XrViewConfigurationView vv[2]={{XR_TYPE_VIEW_CONFIGURATION_VIEW},{XR_TYPE_VIEW_CONFIGURATION_VIEW}}; uint32_t vn; xrEnumerateViewConfigurationViews(I,S,XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO,2,&vn,vv); printf("view rec %ux%u\n",vv[0].recommendedImageRectWidth,vv[0].recommendedImageRectHeight);
 XrSessionCreateInfo sc={XR_TYPE_SESSION_CREATE_INFO,0,0,S}; XrSession s; C(xrCreateSession(I,&sc,&s));
 XrActionSetCreateInfo as={XR_TYPE_ACTION_SET_CREATE_INFO}; strcpy(as.actionSetName,"gaze");strcpy(as.localizedActionSetName,"Gaze"); XrActionSet A; C(xrCreateActionSet(I,&as,&A));
 XrActionCreateInfo ac={XR_TYPE_ACTION_CREATE_INFO}; strcpy(ac.actionName,"gaze_pose");strcpy(ac.localizedActionName,"Gaze pose"); ac.actionType=XR_ACTION_TYPE_POSE_INPUT; XrAction G; C(xrCreateAction(A,&ac,&G));
 XrActionSuggestedBinding b={G,P("/user/eyes_ext/input/gaze_ext/pose")}; XrInteractionProfileSuggestedBinding sb={XR_TYPE_INTERACTION_PROFILE_SUGGESTED_BINDING,0,P("/interaction_profiles/ext/eye_gaze_interaction"),1,&b}; C(xrSuggestInteractionProfileBindings(I,&sb));
 XrSessionActionSetsAttachInfo at={XR_TYPE_SESSION_ACTION_SETS_ATTACH_INFO,0,1,&A}; C(xrAttachSessionActionSets(s,&at));
 XrPosef id={{0,0,0,1},{0,0,0}}; XrActionSpaceCreateInfo asc={XR_TYPE_ACTION_SPACE_CREATE_INFO,0,G,0,id}; XrSpace gs,vs; C(xrCreateActionSpace(s,&asc,&gs));
 XrReferenceSpaceCreateInfo rc={XR_TYPE_REFERENCE_SPACE_CREATE_INFO,0,XR_REFERENCE_SPACE_TYPE_VIEW,id}; C(xrCreateReferenceSpace(s,&rc,&vs));
 struct timespec t0,t; clock_gettime(CLOCK_MONOTONIC,&t0); int run=0,st=0,nact=0,nval=0,ntrk=0,nuniq=0,k=0; XrTime last=0; float mx=9,Mx=-9,my=9,My=-9; double lat=0;
 for(;;){ clock_gettime(CLOCK_MONOTONIC,&t); double el=t.tv_sec-t0.tv_sec+(t.tv_nsec-t0.tv_nsec)*1e-9; if(el>secs)break;
  XrEventDataBuffer ev={XR_TYPE_EVENT_DATA_BUFFER}; while(xrPollEvent(I,&ev)==XR_SUCCESS){ if(ev.type==XR_TYPE_EVENT_DATA_SESSION_STATE_CHANGED){ st=((XrEventDataSessionStateChanged*)&ev)->state; printf("%.2fs state %d\n",el,st); if(st==XR_SESSION_STATE_READY){XrSessionBeginInfo bi={XR_TYPE_SESSION_BEGIN_INFO,0,XR_VIEW_CONFIGURATION_TYPE_PRIMARY_STEREO}; C(xrBeginSession(s,&bi)); run=1;} if(st==XR_SESSION_STATE_STOPPING){xrEndSession(s);run=0;} } ev.type=XR_TYPE_EVENT_DATA_BUFFER; ev.next=0;}
  if(run){ XrActiveActionSet aa={A,0}; XrActionsSyncInfo si={XR_TYPE_ACTIONS_SYNC_INFO,0,1,&aa}; XrResult sr=xrSyncActions(s,&si);
   XrActionStateGetInfo gi={XR_TYPE_ACTION_STATE_GET_INFO,0,G}; XrActionStatePose ps={XR_TYPE_ACTION_STATE_POSE}; xrGetActionStatePose(s,&gi,&ps);
   XrTime now; ((PFN_xrConvertTimespecTimeToTimeKHR)conv)(I,&t,&now);
   XrEyeGazeSampleTimeEXT gt={XR_TYPE_EYE_GAZE_SAMPLE_TIME_EXT}; XrSpaceLocation l={XR_TYPE_SPACE_LOCATION,&gt}; XrResult lr=xrLocateSpace(gs,vs,now,&l);
   int val=!!(l.locationFlags&XR_SPACE_LOCATION_ORIENTATION_VALID_BIT),trk=!!(l.locationFlags&XR_SPACE_LOCATION_ORIENTATION_TRACKED_BIT); XrQuaternionf q=l.pose.orientation;
   float dx=-2*(q.x*q.z+q.w*q.y),dy=-2*(q.y*q.z-q.w*q.x),dz=-(1-2*(q.x*q.x+q.y*q.y)); float yaw=atan2f(dx,-dz)*57.2958f,pit=asinf(fmaxf(-1,fminf(1,dy)))*57.2958f;
   k++; nact+=ps.isActive; nval+=val; ntrk+=trk; if(gt.time&&gt.time!=last){nuniq++;last=gt.time; lat+=(now-gt.time)*1e-6;}
   if(val){mx=fminf(mx,yaw);Mx=fmaxf(Mx,yaw);my=fminf(my,pit);My=fmaxf(My,pit);}
   if(k%100==1)printf("%.2fs sync=%d active=%d locate=%d valid=%d tracked=%d yaw=%.1f pitch=%.1f sampleAge=%.1fms\n",el,sr,ps.isActive,lr,val,trk,yaw,pit,gt.time?(now-gt.time)*1e-6:-1.0); }
  usleep(4000);}
 printf("SUMMARY polls=%d active=%d valid=%d tracked=%d uniqueSamples=%d (%.1f Hz) meanAge=%.1fms yaw[%.1f %.1f] pitch[%.1f %.1f]\n",k,nact,nval,ntrk,nuniq,nuniq/(double)secs,nuniq?lat/nuniq:-1,mx,Mx,my,My);
 xrDestroySession(s); xrDestroyInstance(I); return 0;}
