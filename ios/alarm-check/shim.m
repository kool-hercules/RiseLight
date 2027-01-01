// Loaded into the app by run.mjs, in the simulator only. The app itself is
// unchanged.
#import <AVFAudio/AVFAudio.h>
#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#import <netinet/in.h>
#import <objc/runtime.h>
#import <stdatomic.h>
#import <sys/socket.h>
#import <unistd.h>

// 1. While the file named by ALARM_CHECK_DROP exists, incoming media packets
// vanish. ICE, DTLS, RTCP and signaling still get through, so everything stays
// connected and subscribed. While the same name with "-udp" exists, everything
// over UDP vanishes: a network that lets nothing but signaling through. TCP is
// read with recv(), which this leaves alone. With "-udp-<port>", only what comes
// from that port: each room's LiveKit server has its own. With "-home", what comes
// from anywhere but the ports in ALARM_CHECK_LIVEKIT: the phone left the home Wi-Fi.
static const char *dropFlag, *udpFlag, *homeFlag, *liveKitPorts;
// All that got through this way, for ALARM_CHECK_COUNT.
static atomic_long received;

static int portOf(const struct sockaddr *from) {
    if (!from) return 0;
    if (from->sa_family == AF_INET) return ntohs(((const struct sockaddr_in *)from)->sin_port);
    if (from->sa_family == AF_INET6) return ntohs(((const struct sockaddr_in6 *)from)->sin6_port);
    return 0;
}

static BOOL dropped(int fd, const uint8_t *packet, ssize_t length, const struct sockaddr *from) {
    int type = 0;
    socklen_t size = sizeof type;
    if (!dropFlag || getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &size) != 0 || type != SOCK_DGRAM) return NO;
    if (access(udpFlag, F_OK) == 0) return YES;
    char room[1024];
    snprintf(room, sizeof room, "%s-%d", udpFlag, portOf(from));
    if (access(room, F_OK) == 0) return YES;
    if (homeFlag && access(homeFlag, F_OK) == 0) {
        char port[16];
        snprintf(port, sizeof port, ",%d,", portOf(from));
        if (!strstr(liveKitPorts, port)) return YES;
    }
    // RTP version 2 and not RTCP (RFC 5761).
    if (length < 12 || packet[0] >> 6 != 2 || (packet[1] >= 192 && packet[1] <= 223)) return NO;
    return access(dropFlag, F_OK) == 0;
}

__attribute__((constructor)) static void readFlags(void) {
    const char *flag = getenv("ALARM_CHECK_DROP");
    if (!flag) return;
    asprintf((char **)&udpFlag, "%s-udp", flag);
    if (getenv("ALARM_CHECK_LIVEKIT")) {
        liveKitPorts = strdup(getenv("ALARM_CHECK_LIVEKIT"));
        asprintf((char **)&homeFlag, "%s-home", flag);
    }
    dropFlag = strdup(flag);
}

static ssize_t checked_recvmsg(int fd, struct msghdr *message, int flags) {
    socklen_t nameLength = message->msg_namelen;
    socklen_t controlLength = message->msg_controllen;
    for (;;) {
        message->msg_namelen = nameLength;
        message->msg_controllen = controlLength;
        ssize_t length = recvmsg(fd, message, flags);
        if (length < 0 || message->msg_iovlen < 1) return length;
        if (!dropped(fd, message->msg_iov[0].iov_base, length, message->msg_name)) {
            atomic_fetch_add(&received, length);
            return length;
        }
    }
}

#define INTERPOSE(replacement, original) \
    __attribute__((used)) static struct { const void *new; const void *old; } interpose_##original \
    __attribute__((section("__DATA,__interpose"))) = { (const void *)replacement, (const void *)original };
INTERPOSE(checked_recvmsg, recvmsg)

// 2. While the same name with "-call" exists, the app is told that a phone call
// interrupted its audio, as iOS would; when it goes, that the call ended. The
// audio itself is not touched, which a real call would do.
__attribute__((constructor)) static void simulateCalls(void) {
    static dispatch_source_t timer;
    static BOOL inCall;
    if (!getenv("ALARM_CHECK_DROP")) return;
    NSString *flag = [@(getenv("ALARM_CHECK_DROP")) stringByAppendingString:@"-call"];
    timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(timer, DISPATCH_TIME_NOW, 200 * NSEC_PER_MSEC, 0);
    dispatch_source_set_event_handler(timer, ^{
        BOOL now = access(flag.fileSystemRepresentation, F_OK) == 0;
        if (now == inCall) return;
        inCall = now;
        [NSNotificationCenter.defaultCenter postNotificationName:AVAudioSessionInterruptionNotification object:AVAudioSession.sharedInstance userInfo:@{
            AVAudioSessionInterruptionTypeKey: @(now ? AVAudioSessionInterruptionTypeBegan : AVAudioSessionInterruptionTypeEnded)
        }];
    });
    dispatch_resume(timer);
}

// 3. Notifications posted and taken down, and the alarm's sound going on and off,
// are written to the same name with "-log", one JSON object a line.
static void note(NSDictionary *content) {
    NSMutableDictionary *event = [content mutableCopy];
    event[@"at"] = @((long long)(NSDate.date.timeIntervalSince1970 * 1000));
    NSString *path = [@(getenv("ALARM_CHECK_DROP")) stringByAppendingString:@"-log"];
    NSMutableData *line = [[NSJSONSerialization dataWithJSONObject:event options:0 error:nil] mutableCopy];
    [line appendBytes:"\n" length:1];
    FILE *file = fopen(path.fileSystemRepresentation, "a");
    if (!file) return;
    fwrite(line.bytes, 1, line.length, file);
    fclose(file);
}

static void replace(Class class, SEL selector, id (^make)(IMP original)) {
    Method method = class_getInstanceMethod(class, selector);
    if (!method) { NSLog(@"alarm-check: no %@", NSStringFromSelector(selector)); return; }
    method_setImplementation(method, imp_implementationWithBlock(make(method_getImplementation(method))));
}

static NSHashTable *engines;
static __weak AVAudioPlayer *siren;

// Some of these calls wait for iOS's notification service. Both ends are noted,
// so one that is still waiting shows.
static void timed(NSString *name, void (^call)(void)) {
    note(@{@"asks": name});
    call();
    note(@{@"answered": name});
}

__attribute__((constructor)) static void follow(void) {
    if (!getenv("ALARM_CHECK_DROP")) return;
    Class center = UNUserNotificationCenter.class;
    SEL add = @selector(addNotificationRequest:withCompletionHandler:);
    replace(center, add, ^id(IMP original) { return (id)^(id self, UNNotificationRequest *request, id done) {
        note(@{@"posted": request.identifier, @"title": request.content.title, @"body": request.content.body, @"later": @(request.trigger != nil), @"sound": @(request.content.sound != nil), @"level": @(request.content.interruptionLevel), @"thread": request.content.threadIdentifier});
        timed(@"add", ^{ ((void (*)(id, SEL, id, id))original)(self, add, request, done); });
    }; });
    SEL removal = @selector(removeDeliveredNotificationsWithIdentifiers:);
    replace(center, removal, ^id(IMP original) { return (id)^(id self, NSArray *ids) {
        for (NSString *name in ids) note(@{@"removed": name});
        timed(@"removeDelivered", ^{ ((void (*)(id, SEL, id))original)(self, removal, ids); });
    }; });
    SEL cancel = @selector(removePendingNotificationRequestsWithIdentifiers:);
    replace(center, cancel, ^id(IMP original) { return (id)^(id self, NSArray *ids) {
        timed(@"removePending", ^{ ((void (*)(id, SEL, id))original)(self, cancel, ids); });
    }; });
    // Its question would cover the app, so only ALARM_CHECK_ASK really asks it. With
    // ALARM_CHECK_DELIVER notifications are allowed without one, but quietly, which
    // the app reports as turned off. With ALARM_CHECK_REFUSE the parent refused.
    SEL ask = @selector(requestAuthorizationWithOptions:completionHandler:);
    replace(center, ask, ^id(IMP original) { return (id)^(id self, NSUInteger options, void (^done)(BOOL, NSError *)) {
        if (getenv("ALARM_CHECK_DELIVER")) ((void (*)(id, SEL, NSUInteger, id))original)(self, ask, options | UNAuthorizationOptionProvisional, done);
        else if (getenv("ALARM_CHECK_ASK") && !getenv("ALARM_CHECK_REFUSE")) ((void (*)(id, SEL, NSUInteger, id))original)(self, ask, options, done);
        else done(!getenv("ALARM_CHECK_REFUSE"), nil);
    }; });
    if (getenv("ALARM_CHECK_REFUSE")) {
        Method status = class_getInstanceMethod(UNNotificationSettings.class, @selector(authorizationStatus));
        method_setImplementation(status, imp_implementationWithBlock(^UNAuthorizationStatus(id self) { return UNAuthorizationStatusDenied; }));
    }
    // The other player loops one second of silence.
    for (NSString *name in @[@"play", @"stop"]) {
        SEL selector = NSSelectorFromString(name);
        replace(AVAudioPlayer.class, selector, ^id(IMP original) { return (id)^BOOL(AVAudioPlayer *self) {
            if (self.duration > 1.1) { note(@{@"alarm": name}); siren = self; self.meteringEnabled = YES; }
            // With ALARM_CHECK_SILENT nothing the app plays by itself reaches the Mac's speakers.
            if (getenv("ALARM_CHECK_SILENT")) self.volume = 0;
            return ((BOOL (*)(id, SEL))original)(self, selector);
        }; });
    }
    // Asking it to play is not yet a sound: it sounds while its position moves and
    // something loud was played in the last second (the clip pauses for half of one).
    // Off at first: an app that died while it sounded can't have said so.
    note(@{@"sounding": @NO});
    static dispatch_source_t listener;
    listener = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(listener, DISPATCH_TIME_NOW, 230 * NSEC_PER_MSEC, 0);
    dispatch_source_set_event_handler(listener, ^{
        static NSTimeInterval position, loud;
        static BOOL sounding;
        NSTimeInterval time = NSProcessInfo.processInfo.systemUptime;
        [siren updateMeters];
        BOOL silent = getenv("ALARM_CHECK_SILENT") != NULL;
        if (siren.isPlaying && (silent || [siren averagePowerForChannel:0] > -40)) loud = time;
        BOOL now = siren.isPlaying && (silent || siren.volume > 0) && siren.currentTime != position && time - loud < 1.2;
        position = siren.currentTime;
        if (now != sounding) note(@{@"sounding": @(sounding = now)});
    });
    dispatch_resume(listener);
    // 4. The same name with "-engine" stops the engine that plays every room, once.
    engines = [NSHashTable weakObjectsHashTable];
    SEL start = @selector(startAndReturnError:);
    replace(AVAudioEngine.class, start, ^id(IMP original) { return (id)^BOOL(id self, NSError **error) {
        @synchronized (engines) { [engines addObject:self]; }
        return ((BOOL (*)(id, SEL, NSError **))original)(self, start, error);
    }; });
    static dispatch_source_t timer;
    NSString *flag = [@(getenv("ALARM_CHECK_DROP")) stringByAppendingString:@"-engine"];
    timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
    dispatch_source_set_timer(timer, DISPATCH_TIME_NOW, 200 * NSEC_PER_MSEC, 0);
    dispatch_source_set_event_handler(timer, ^{
        if (unlink(flag.fileSystemRepresentation) != 0) return;
        @synchronized (engines) {
            for (AVAudioEngine *engine in engines) if (engine.isRunning) { [engine stop]; note(@{@"engine": @"stopped"}); }
        }
    });
    dispatch_resume(timer);
}

// 5. With ALARM_CHECK_SILENT no room is heard on the Mac either, muted in the app or not: every
// track plays at no volume, and so does the mixer of every engine. The app measures the
// sound before that. What leads to each engine's output is written down, to see that it's the mixer.
static void hush(AVAudioEngine *engine, BOOL tell) {
    @try {
        engine.mainMixerNode.outputVolume = 0;
        if (!tell) return;
        AVAudioNode *last = [engine inputConnectionPointForNode:engine.outputNode inputBus:0].node;
        note(@{@"silent": @(last == engine.mainMixerNode && engine.mainMixerNode.outputVolume == 0), @"through": last ? NSStringFromClass(last.class) : @"nothing"});
    } @catch (NSException *problem) { note(@{@"silent": @NO, @"through": problem.reason ?: @""}); }
}

__attribute__((constructor)) static void silence(void) {
    if (!getenv("ALARM_CHECK_SILENT") || !getenv("ALARM_CHECK_DROP")) return;
    SEL set = @selector(setVolume:);
    replace(NSClassFromString(@"LKRTCAudioSource"), set, ^id(IMP original) { return (id)^(id self, double wanted) {
        ((void (*)(id, SEL, double))original)(self, set, 0);
        note(@{@"volume": @(wanted), @"played": @([[self valueForKey:@"volume"] doubleValue])});
    }; });
    SEL start = @selector(startAndReturnError:);
    replace(AVAudioEngine.class, start, ^id(IMP original) { return (id)^BOOL(AVAudioEngine *self, NSError **error) {
        hush(self, NO);
        BOOL started = ((BOOL (*)(id, SEL, NSError **))original)(self, start, error);
        hush(self, YES);
        return started;
    }; });
}

// With ALARM_CHECK_PROBE: only asks iOS's notification service something, to see when it answers.
__attribute__((constructor)) static void probe(void) {
    if (!getenv("ALARM_CHECK_PROBE") || !getenv("ALARM_CHECK_DROP")) return;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        [UNUserNotificationCenter.currentNotificationCenter removePendingNotificationRequestsWithIdentifiers:@[@"alarm-check"]];
        note(@{@"ready": @YES});
    });
}

// 6. With ALARM_CHECK_DELIVER: once a second, what iOS itself says is on the Lock Screen.
__attribute__((constructor)) static void deliver(void) {
    static dispatch_source_t timer;
    if (!getenv("ALARM_CHECK_DELIVER") || !getenv("ALARM_CHECK_DROP")) return;
    timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_global_queue(QOS_CLASS_UTILITY, 0));
    dispatch_source_set_timer(timer, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), NSEC_PER_SEC, 0);
    dispatch_source_set_event_handler(timer, ^{
        [UNUserNotificationCenter.currentNotificationCenter getDeliveredNotificationsWithCompletionHandler:^(NSArray<UNNotification *> *up) {
            note(@{@"delivered": [up valueForKeyPath:@"request.identifier"]});
        }];
    });
    dispatch_resume(timer);
}

// 7. With ALARM_CHECK_COUNT: once a second, how many bytes of sound and picture this phone has received.
__attribute__((constructor)) static void count(void) {
    static dispatch_source_t timer;
    if (!getenv("ALARM_CHECK_COUNT") || !getenv("ALARM_CHECK_DROP")) return;
    timer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_global_queue(QOS_CLASS_UTILITY, 0));
    dispatch_source_set_timer(timer, DISPATCH_TIME_NOW, NSEC_PER_SEC, 0);
    dispatch_source_set_event_handler(timer, ^{ note(@{@"received": @(atomic_load(&received))}); });
    dispatch_resume(timer);
}

// 8. With a VPN on the Mac, WebRTC in a simulator offers nothing but the VPN's address, which can't reach
// a server on the same Mac. This tells it to leave the VPN out.

@interface NSObject (FactoryOptions)
@property(nonatomic) BOOL ignoreVPNNetworkAdapter;
- (void)setOptions:(id)options;
@end

typedef id (*Create)(id, SEL, id, id, id);
static Create original;

static id create(id factory, SEL selector, id configuration, id constraints, id delegate) {
    id options = [NSClassFromString(@"LKRTCPeerConnectionFactoryOptions") new];
    [options setIgnoreVPNNetworkAdapter:YES];
    [factory setOptions:options];
    return original(factory, selector, configuration, constraints, delegate);
}

__attribute__((constructor)) static void install(void) {
    Method method = class_getInstanceMethod(NSClassFromString(@"LKRTCPeerConnectionFactory"), NSSelectorFromString(@"peerConnectionWithConfiguration:constraints:delegate:"));
    if (!method) { NSLog(@"alarm-check: WebRTC not found, VPN not skipped"); return; }
    original = (Create)method_getImplementation(method);
    method_setImplementation(method, (IMP)create);
}
