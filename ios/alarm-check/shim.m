// Loaded into the app by run.mjs, in the simulator only. The app itself is
// unchanged.
#import <Foundation/Foundation.h>
#import <objc/runtime.h>
#import <sys/socket.h>
#import <unistd.h>

// 1. While the file named by ALARM_CHECK_DROP exists, incoming media packets
// vanish. ICE, DTLS, RTCP and signaling still get through, so everything stays
// connected and subscribed.
static BOOL dropped(const uint8_t *packet, ssize_t length) {
    static const char *flag;
    if (!flag) flag = getenv("ALARM_CHECK_DROP") ?: "";
    // RTP version 2 and not RTCP (RFC 5761).
    if (length < 12 || packet[0] >> 6 != 2 || (packet[1] >= 192 && packet[1] <= 223)) return NO;
    return access(flag, F_OK) == 0;
}

static ssize_t checked_recvfrom(int fd, void *buffer, size_t size, int flags, struct sockaddr *from, socklen_t *fromLength) {
    for (;;) {
        ssize_t length = recvfrom(fd, buffer, size, flags, from, fromLength);
        if (length < 0 || !dropped(buffer, length)) return length;
    }
}

static ssize_t checked_recvmsg(int fd, struct msghdr *message, int flags) {
    socklen_t nameLength = message->msg_namelen;
    socklen_t controlLength = message->msg_controllen;
    for (;;) {
        message->msg_namelen = nameLength;
        message->msg_controllen = controlLength;
        ssize_t length = recvmsg(fd, message, flags);
        if (length < 0 || message->msg_iovlen < 1 || !dropped(message->msg_iov[0].iov_base, length)) return length;
    }
}

#define INTERPOSE(replacement, original) \
    __attribute__((used)) static struct { const void *new; const void *old; } interpose_##original \
    __attribute__((section("__DATA,__interpose"))) = { (const void *)replacement, (const void *)original };
INTERPOSE(checked_recvfrom, recvfrom)
INTERPOSE(checked_recvmsg, recvmsg)

// 2. With a VPN on the Mac,
// WebRTC in a simulator offers nothing but the VPN's address, which can't reach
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
