// The overlay model against a fake daemon: the root, the folder states cache, live updates and the limits.
#include "failonwarning.h"
#include "daemonclient.h"
#include "fakedaemon.h"
#include "overlaymodel.h"

#include <QElapsedTimer>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QRegularExpression>
#include <QSet>
#include <QSignalSpy>
#include <QTest>
#include <QUrl>
#include <unistd.h>

namespace {
const QString kDrive = QStringLiteral("/home/u/ProtonDrive");
const QString kDocs = QStringLiteral("/home/u/Documents");
const QString kLocal = QStringLiteral("emblem-protondrive-local");
const QString kCloud = QStringLiteral("emblem-protondrive-cloud");
const QString kSyncing = QStringLiteral("emblem-synchronizing");

Timings quick() {
    Timings t;
    t.connectMs = 200;
    t.readMs = 300;
    t.eventsIdleMs = 10000;  // the fake sends no pings
    t.rootRetryMs = 400;
    t.staleMs = 300;
    t.backoffMs = {50, 100};
    return t;
}

// For tests that hold a request: it must not time out meanwhile
Timings patient() {
    Timings t = quick();
    t.readMs = 3000;
    return t;
}

QString in(const QString &rel) { return kDrive + QLatin1Char('/') + rel; }

QByteArray statesTarget(const QString &folder) { return "/fm/states?path=" + QUrl::toPercentEncoding(folder, "/"); }

QByteArray rootJson(const QString &syncDir = kDrive, const char *mode = "plain", bool mounted = true, const QStringList &backups = {}) {
    return QJsonDocument(QJsonObject{{"syncDir", syncDir},
                                     {"mode", QString::fromLatin1(mode)},
                                     {"mounted", mounted},
                                     {"backups", QJsonArray::fromStringList(backups)}})
        .toJson(QJsonDocument::Compact);
}

QJsonValue state(const char *availability, const char *transfer = nullptr) {
    return QJsonObject{{"availability", QString::fromLatin1(availability)},
                       {"transfer", transfer ? QJsonValue(QString::fromLatin1(transfer)) : QJsonValue(QJsonValue::Null)}};
}

QByteArray statesJson(const QString &folder, const QJsonObject &children) {
    return QJsonDocument(QJsonObject{{"path", folder}, {"self", QJsonValue::Null}, {"children", children}}).toJson(QJsonDocument::Compact);
}

// How many times target was asked for
int asked(const FakeDaemon &d, const QByteArray &target) {
    int n = 0;
    for (const QByteArray &r : d.requests())
        if (r.startsWith("GET " + target + " HTTP/1.1\r\n")) ++n;
    return n;
}

int statesAsked(const FakeDaemon &d) {
    int n = 0;
    for (const QByteArray &r : d.requests())
        if (r.startsWith("GET /fm/states?")) ++n;
    return n;
}

struct Rig {
    explicit Rig(const Timings &t = quick()) : client(d.socketPath(), getuid(), t), model(&client, t), spy(&model, &OverlayModel::overlaysChanged) {}

    QString emittedPath(qsizetype i) const { return spy.at(i).at(0).toString(); }
    QStringList emittedOverlays(qsizetype i) const { return spy.at(i).at(1).toStringList(); }

    FakeDaemon d;
    DaemonClient client;
    OverlayModel model;
    QSignalSpy spy;
};

// The event stream up, with its hello (which resets the model) handled
bool streamUp(Rig &r) {
    QSignalSpy resets(&r.client, &DaemonClient::reset);
    r.client.startEvents();
    if (!QTest::qWaitFor([&] { return r.d.openStreams() == 1; }, 2000)) return false;
    r.d.pushEvent(R"({"type":"hello","syncDir":"/home/u/ProtonDrive","mode":"plain"})");
    return resets.wait(2000);
}

// The model knows the root: an item asked in a folder of its own has had its states asked for
bool learnRoot(Rig &r) {
    const QString folder = in(QStringLiteral("learn"));
    r.d.setReply(statesTarget(folder), statesJson(folder, {}));
    r.model.overlaysFor(folder + QStringLiteral("/x"));
    return QTest::qWaitFor([&] { return asked(r.d, statesTarget(folder)) == 1; }, 2000);
}
}  // namespace

class TestOverlayModel : public QObject {
    Q_OBJECT

private Q_SLOTS:
    void init() { failOnAnyWarning(); }
    void cleanup() { checkNoWarnings(); }

    // --- the root ---
    void beforeTheRootIsKnownNothingShowsAndTheRootIsAskedOnce() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("downloaded")}}));
        for (const char *name : {"a", "b", "c"}) QVERIFY(r.model.overlaysFor(in(QString::fromLatin1(name))).isEmpty());
        QTRY_COMPARE(asked(r.d, statesTarget(kDrive)), 1);  // the items asked before the root came are followed up
        QCOMPARE(asked(r.d, "/fm/root"), 1);
        QTRY_COMPARE(r.spy.size(), 1);
        QCOMPARE(r.emittedPath(0), in("a"));
        r.model.overlaysFor(in("d"));
        QCOMPARE(asked(r.d, "/fm/root"), 1);
    }
    void aRootFailureIsRetriedAfterRootRetryMs() {
        Rig r;  // no /fm/root reply yet: the fake answers 404
        r.model.overlaysFor(in("a"));
        QTRY_COMPARE(asked(r.d, "/fm/root"), 1);
        QElapsedTimer t;
        t.start();
        QTest::qWait(200);
        r.model.overlaysFor(in("a"));  // asking again doesn't ask sooner
        QCOMPARE(asked(r.d, "/fm/root"), 1);
        r.d.setReply("/fm/root", rootJson());
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("downloaded")}}));
        QTRY_COMPARE_WITH_TIMEOUT(asked(r.d, "/fm/root"), 2, 2000);
        QVERIFY2(t.elapsed() >= 330, qPrintable(QString::number(t.elapsed())));
        QTRY_COMPARE(r.spy.size(), 1);  // and the item asked meanwhile gets its emblem
        QCOMPARE(r.emittedOverlays(0), QStringList{kLocal});
    }
    void anUnmountedVirtualDriveShowsNothingAndAsksForNoStates() {
        Rig r;
        r.d.setReply("/fm/root", rootJson(kDrive, "virtual", false));
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("downloaded")}}));
        r.model.overlaysFor(in("a"));
        QTRY_COMPARE(asked(r.d, "/fm/root"), 1);
        QTest::qWait(100);
        for (const QString &p : {in("a"), in("sub/b"), in("x/y/z")}) QVERIFY(r.model.overlaysFor(p).isEmpty());
        QTest::qWait(100);
        QCOMPARE(statesAsked(r.d), 0);
        QCOMPARE(r.spy.size(), 0);
        // Mounted later (the daemon sends no event for it): the root is checked again, and the items show
        r.d.setReply("/fm/root", rootJson(kDrive, "virtual", true));
        QTRY_COMPARE_WITH_TIMEOUT(r.spy.size(), 1, 2000);
        QCOMPARE(r.emittedPath(0), in("a"));
        QCOMPARE(r.emittedOverlays(0), QStringList{kLocal});
    }

    void anEjectNoticedWhileTheStreamIsUpTakesTheEmblemAwayAndMountingBringsItBack() {
        Rig r;
        r.d.setReply("/fm/root", rootJson(kDrive, "virtual", true));
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("downloaded")}}));
        QVERIFY(streamUp(r));
        r.model.overlaysFor(in("a"));
        QTRY_COMPARE(r.spy.size(), 1);
        QCOMPARE(r.emittedOverlays(0), QStringList{kLocal});
        // Ejected: the daemon sends no event, so the periodic root check is what notices
        r.d.setReply("/fm/root", rootJson(kDrive, "virtual", false));
        QTRY_COMPARE_WITH_TIMEOUT(r.spy.size(), 2, 800);  // within 2 x rootRetryMs
        QCOMPARE(r.emittedPath(1), in("a"));
        QCOMPARE(r.emittedOverlays(1), QStringList());
        const int states = statesAsked(r.d);
        QVERIFY(r.model.overlaysFor(in("a")).isEmpty());
        QTest::qWait(300);
        QCOMPARE(statesAsked(r.d), states);  // none after it
        // Mounted again
        r.d.setReply("/fm/root", rootJson(kDrive, "virtual", true));
        QTRY_COMPARE_WITH_TIMEOUT(r.spy.size(), 3, 2000);
        QCOMPARE(r.emittedPath(2), in("a"));
        QCOMPARE(r.emittedOverlays(2), QStringList{kLocal});
    }
    void aPlainDriveIsNotCheckedAgain() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        QVERIFY(learnRoot(r));
        QTest::qWait(1000);  // 2.5 x rootRetryMs
        QCOMPARE(asked(r.d, "/fm/root"), 1);
    }
    void withNoDaemonTheRootIsAskedAtGrowingIntervals() {
        Timings t = quick();
        t.rootRetryMs = 100;
        Rig r(t);  // no /fm/root reply: refused each time
        r.model.overlaysFor(in("a"));
        QElapsedTimer clock;
        clock.start();
        QList<qint64> at;
        for (int n = 1; n <= 4; ++n) {
            QVERIFY(QTest::qWaitFor([&] { return asked(r.d, "/fm/root") >= n; }, 5000));
            at << clock.elapsed();
        }
        const qint64 first = at[1] - at[0], second = at[2] - at[1], third = at[3] - at[2];  // about 100, 200, 400 ms
        QVERIFY2(first >= 80 && second >= 150 && third >= 300, qPrintable(QString::number(first) + " " + QString::number(second) + " " + QString::number(third)));
    }

    // --- which paths ---
    void pathsOutsideTheDriveOrTheDriveItselfShowNothing() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        QVERIFY(learnRoot(r));
        const QStringList paths = {QStringLiteral("/home/u/Other/a"), kDrive, kDrive + QLatin1Char('/'), QStringLiteral("/home/u/ProtonDriveX/a"),
                                   QStringLiteral("/home/u"), QStringLiteral("/"), QStringLiteral("ProtonDrive/a"), QString(), in("../Other/a")};
        for (const QString &p : paths) QVERIFY2(r.model.overlaysFor(p).isEmpty(), qPrintable(p));
        QTest::qWait(100);
        QCOMPARE(statesAsked(r.d), 1);  // only learnRoot's
    }

    // --- states ---
// --- backed-up folders (#718) ---
    void itemsInABackedUpFolderGetTheirEmblemWithTheDriveMountedOrNot_data() {
        QTest::addColumn<bool>("mounted");
        QTest::newRow("mounted") << true;
        QTest::newRow("not mounted") << false;
    }
    void itemsInABackedUpFolderGetTheirEmblemWithTheDriveMountedOrNot() {
        QFETCH(bool, mounted);
        Rig r;
        r.d.setReply("/fm/root", rootJson(kDrive, "virtual", mounted, {kDocs}));
        r.d.setReply(statesTarget(kDocs), statesJson(kDocs, {{"a.txt", state("pinned", "syncing")}}));
        QCOMPARE(r.model.overlaysFor(kDocs + QStringLiteral("/a.txt")), QStringList());
        QVERIFY(r.spy.wait(2000));
        QCOMPARE(r.emittedPath(0), kDocs + QStringLiteral("/a.txt"));
        QCOMPARE(r.emittedOverlays(0), QStringList{kSyncing});
        QCOMPARE(r.model.overlaysFor(kDocs + QStringLiteral("/a.txt")), QStringList{kSyncing});
        // Neither the folder itself, as for the drive, nor one whose name only starts like it
        QCOMPARE(r.model.overlaysFor(kDocs), QStringList());
        QCOMPARE(r.model.overlaysFor(kDocs + QStringLiteral("-old/a.txt")), QStringList());
        QTest::qWait(100);
        QCOMPARE(statesAsked(r.d), 1);
    }

    void aFolderOpenAsItIsAddedOrRemovedGetsOrLosesItsEmblems() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        r.d.setReply(statesTarget(kDocs), statesJson(kDocs, {{"a.txt", state("downloaded")}}));
        QVERIFY(streamUp(r));
        QVERIFY(learnRoot(r));
        QCOMPARE(r.model.overlaysFor(kDocs + QStringLiteral("/a.txt")), QStringList());
        QTest::qWait(100);
        QCOMPARE(asked(r.d, statesTarget(kDocs)), 0);

        r.d.setReply("/fm/root", rootJson(kDrive, "plain", true, {kDocs}));
        r.d.pushEvent(R"({"type":"reset","syncDir":"/home/u/ProtonDrive","mode":"plain","backups":["/home/u/Documents"]})");
        QVERIFY(r.spy.wait(2000));
        QCOMPARE(r.emittedPath(0), kDocs + QStringLiteral("/a.txt"));
        QCOMPARE(r.emittedOverlays(0), QStringList{kLocal});

        for (const bool again : {false, true}) {  // Removed, then added and removed once more: still followed
            r.spy.clear();
            r.d.setReply("/fm/root", again ? rootJson(kDrive, "plain", true, {kDocs}) : rootJson());
            r.d.pushEvent(R"({"type":"reset","syncDir":"/home/u/ProtonDrive","mode":"plain","backups":[]})");
            QVERIFY(r.spy.wait(2000));
            QCOMPARE(r.emittedPath(0), kDocs + QStringLiteral("/a.txt"));
            QCOMPARE(r.emittedOverlays(0), again ? QStringList{kLocal} : QStringList());
        }
    }

    // Nothing of the drive was opened in this Dolphin: the root must be asked again all the same
    void aFolderAddedWithOnlyItsOwnWindowOpenGetsItsEmblems_data() {
        QTest::addColumn<bool>("failsOnce");
        QTest::newRow("answered") << false;
        QTest::newRow("answered at the second ask") << true;
    }
    void aFolderAddedWithOnlyItsOwnWindowOpenGetsItsEmblems() {
        QFETCH(bool, failsOnce);
        Rig r;
        r.d.setReply("/fm/root", rootJson(kDrive, "virtual"));
        r.d.setReply(statesTarget(kDocs), statesJson(kDocs, {{"a.txt", state("downloaded")}}));
        QVERIFY(streamUp(r));
        QCOMPARE(r.model.overlaysFor(kDocs + QStringLiteral("/a.txt")), QStringList());
        QTRY_COMPARE(asked(r.d, "/fm/root"), 1);
        QTest::qWait(900);  // more than 2 x rootRetryMs
        QCOMPARE(asked(r.d, "/fm/root"), 1);  // with nothing of the drive open, its mount isn't checked again and again

        if (failsOnce) r.d.setReply("/fm/root", R"({"error":"starting"})", 503);
        else r.d.setReply("/fm/root", rootJson(kDrive, "virtual", true, {kDocs}));
        r.d.pushEvent(R"({"type":"reset","syncDir":"/home/u/ProtonDrive","mode":"virtual","backups":["/home/u/Documents"]})");
        QTRY_COMPARE(asked(r.d, "/fm/root"), 2);
        if (failsOnce) r.d.setReply("/fm/root", rootJson(kDrive, "virtual", true, {kDocs}));
        QTRY_COMPARE_WITH_TIMEOUT(r.spy.size(), 1, 2000);
        QCOMPARE(r.emittedPath(0), kDocs + QStringLiteral("/a.txt"));
        QCOMPARE(r.emittedOverlays(0), QStringList{kLocal});
    }

    void onlyTheLatestItemsOutsideAreRemembered() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        r.d.setReply(statesTarget(kDocs), statesJson(kDocs, {{"first", state("downloaded")}, {"last", state("downloaded")}}));
        QVERIFY(streamUp(r));
        QVERIFY(learnRoot(r));
        r.model.overlaysFor(kDocs + QStringLiteral("/first"));
        for (int i = 0; i < OverlayModel::kElsewhereLimit - 1; ++i) r.model.overlaysFor(QStringLiteral("/home/u/Pictures/%1.jpg").arg(i));
        r.model.overlaysFor(kDocs + QStringLiteral("/last"));
        r.d.setReply("/fm/root", rootJson(kDrive, "plain", true, {kDocs}));
        r.d.pushEvent(R"({"type":"reset","syncDir":"/home/u/ProtonDrive","mode":"plain","backups":["/home/u/Documents"]})");
        QVERIFY(r.spy.wait(2000));
        QTest::qWait(50);
        QCOMPARE(r.spy.size(), 1);
        QCOMPARE(r.emittedPath(0), kDocs + QStringLiteral("/last"));
    }

    void aDaemonThatNamesNoBackedUpFoldersOrNonsense() {
        Rig r;
        r.d.setReply("/fm/root", R"({"syncDir":"/home/u/ProtonDrive","mode":"plain","mounted":true,"backups":[1,"relative",null]})");
        QVERIFY(learnRoot(r));
        QCOMPARE(r.model.overlaysFor(kDocs + QStringLiteral("/a.txt")), QStringList());
        QTest::qWait(100);
        QCOMPARE(statesAsked(r.d), 1);
    }

    void theFirstAskShowsNothingThenTheAnswerIsEmittedAndCached() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("downloaded")}}));
        QVERIFY(r.model.overlaysFor(in("a")).isEmpty());
        QTRY_COMPARE(r.spy.size(), 1);
        QCOMPARE(r.emittedPath(0), in("a"));
        QCOMPARE(r.emittedOverlays(0), QStringList{kLocal});
        QCOMPARE(r.model.overlaysFor(in("a")), QStringList{kLocal});
        QCOMPARE(asked(r.d, statesTarget(kDrive)), 1);
        QCOMPARE(r.spy.size(), 1);
    }
    void fiveThousandItemsInOneFolderMakeOneRequest() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        QVERIFY(learnRoot(r));
        QJsonObject children;
        for (int i = 0; i < 5000; ++i) children.insert(QStringLiteral("f%1").arg(i), state(i % 2 ? "downloaded" : "online-only"));
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, children));
        for (int i = 0; i < 5000; ++i) QVERIFY(r.model.overlaysFor(in(QStringLiteral("f%1").arg(i))).isEmpty());
        QTRY_COMPARE(r.spy.size(), 5000);
        QCOMPARE(asked(r.d, statesTarget(kDrive)), 1);
        QHash<QString, QStringList> got;
        for (qsizetype i = 0; i < r.spy.size(); ++i) got.insert(r.emittedPath(i), r.emittedOverlays(i));
        QCOMPARE(got.size(), 5000);
        for (int i = 0; i < 5000; ++i) QCOMPARE(got.value(in(QStringLiteral("f%1").arg(i))), QStringList{i % 2 ? kLocal : kCloud});
    }
    void aNullOrMissingChildShowsNothingAndEmitsNothing() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("downloaded")}, {"n", QJsonValue::Null}, {"odd", 42}}));
        for (const char *name : {"a", "n", "odd", "missing"}) r.model.overlaysFor(in(QString::fromLatin1(name)));
        QTRY_COMPARE(r.spy.size(), 1);
        QTest::qWait(50);
        QCOMPARE(r.spy.size(), 1);
        QCOMPARE(r.emittedPath(0), in("a"));
        for (const char *name : {"n", "odd", "missing"}) QVERIFY(r.model.overlaysFor(in(QString::fromLatin1(name))).isEmpty());
    }
    void aFailedStatesRequestShowsNothing() {
        Rig r;  // without a stream, so that the cached folder goes stale
        r.d.setReply("/fm/root", rootJson());
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("downloaded")}, {"b", QJsonValue::Null}}));
        r.model.overlaysFor(in("a"));
        r.model.overlaysFor(in("b"));
        QTRY_COMPARE(r.spy.size(), 1);
        QTest::qWait(350);
        r.d.setReply(statesTarget(kDrive), R"({"error":"busy"})", 503);
        QCOMPARE(r.model.overlaysFor(in("a")), QStringList{kLocal});  // stale, while it is asked again
        QTRY_COMPARE(r.spy.size(), 2);  // the daemon couldn't say: no emblem rather than an old one
        QCOMPARE(r.emittedPath(1), in("a"));
        QCOMPARE(r.emittedOverlays(1), QStringList());
        QTest::qWait(50);
        QCOMPARE(r.spy.size(), 2);  // b had none to take away
    }

    // --- live updates ---
    void aChangedPathRefetchesItsFolderAndEmitsOnlyWhatChanged() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("downloaded")}, {"b", state("online-only")}, {"c", QJsonValue::Null}}));
        QVERIFY(streamUp(r));
        for (const char *name : {"a", "b", "c"}) r.model.overlaysFor(in(QString::fromLatin1(name)));
        QTRY_COMPARE(r.spy.size(), 2);
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("downloaded")}, {"b", state("online-only", "syncing")}, {"c", QJsonValue::Null}}));
        r.d.pushEvent(R"({"type":"changed","paths":["/home/u/ProtonDrive","/home/u/ProtonDrive/b"],"subtrees":[]})");
        QTRY_COMPARE(asked(r.d, statesTarget(kDrive)), 2);
        QTRY_COMPARE(r.spy.size(), 3);
        QTest::qWait(50);
        QCOMPARE(r.spy.size(), 3);
        QCOMPARE(r.emittedPath(2), in("b"));
        QCOMPARE(r.emittedOverlays(2), QStringList{kSyncing});
        QCOMPARE(r.model.overlaysFor(in("b")), QStringList{kSyncing});
        QCOMPARE(asked(r.d, statesTarget(kDrive)), 2);
    }
    void aChangedSubtreeDropsEveryCachedFolderUnderIt() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        const QString s = in("s"), t = in("s/t"), o = in("o");
        for (const QString &f : {s, t, o}) r.d.setReply(statesTarget(f), statesJson(f, {{"x", state("downloaded")}}));
        QVERIFY(streamUp(r));
        for (const QString &f : {s, t, o}) r.model.overlaysFor(f + QStringLiteral("/x"));
        QTRY_COMPARE(r.spy.size(), 3);
        for (const QString &f : {s, t, o}) r.d.setReply(statesTarget(f), statesJson(f, {{"x", state("downloaded", "syncing")}}));
        r.d.pushEvent(R"({"type":"changed","paths":[],"subtrees":["/home/u/ProtonDrive/s"]})");
        QTRY_COMPARE(r.spy.size(), 5);
        QTest::qWait(50);
        QCOMPARE(r.spy.size(), 5);
        QCOMPARE(asked(r.d, statesTarget(s)), 2);
        QCOMPARE(asked(r.d, statesTarget(t)), 2);
        QCOMPARE(asked(r.d, statesTarget(o)), 1);
        QCOMPARE(r.model.overlaysFor(t + QStringLiteral("/x")), QStringList{kSyncing});
        QCOMPARE(r.model.overlaysFor(o + QStringLiteral("/x")), QStringList{kLocal});  // outside the subtree: kept
    }
    void aResetForgetsTheRootAndTheCacheThenRefreshesTrackedItems() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("downloaded")}, {"b", state("online-only")}}));
        QVERIFY(streamUp(r));
        r.model.overlaysFor(in("a"));
        r.model.overlaysFor(in("b"));
        QTRY_COMPARE(r.spy.size(), 2);
        QCOMPARE(asked(r.d, "/fm/root"), 1);
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("downloaded")}, {"b", state("downloaded")}}));
        r.d.pushEvent(R"({"type":"reset","syncDir":"/home/u/ProtonDrive","mode":"plain"})");
        QTRY_COMPARE(r.spy.size(), 3);
        QCOMPARE(asked(r.d, "/fm/root"), 2);
        QCOMPARE(asked(r.d, statesTarget(kDrive)), 2);
        QCOMPARE(r.emittedPath(2), in("b"));
        QCOMPARE(r.emittedOverlays(2), QStringList{kLocal});
        QTest::qWait(50);
        QCOMPARE(r.spy.size(), 3);
    }
    void aResetToAnotherSyncFolderTakesTheOldItemsEmblemsAway() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("downloaded")}, {"b", QJsonValue::Null}}));
        QVERIFY(streamUp(r));
        r.model.overlaysFor(in("a"));
        r.model.overlaysFor(in("b"));
        QTRY_COMPARE(r.spy.size(), 1);
        r.d.setReply("/fm/root", rootJson(QStringLiteral("/home/u/Elsewhere")));
        r.d.pushEvent(R"({"type":"reset","syncDir":"/home/u/Elsewhere","mode":"plain"})");
        QTRY_COMPARE(r.spy.size(), 2);
        QCOMPARE(r.emittedPath(1), in("a"));
        QCOMPARE(r.emittedOverlays(1), QStringList());
        QTest::qWait(50);
        QCOMPARE(r.spy.size(), 2);
        QCOMPARE(asked(r.d, statesTarget(kDrive)), 1);
        QVERIFY(r.model.overlaysFor(in("a")).isEmpty());
    }
    void aReconnectsHelloRefreshesTrackedItems() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("online-only")}}));
        QVERIFY(streamUp(r));
        r.model.overlaysFor(in("a"));
        QTRY_COMPARE(r.spy.size(), 1);
        // The daemon restarts: the stream drops, comes back, and says hello
        r.d.dropStreams();
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("pinned")}}));
        QTRY_COMPARE(r.spy.size(), 2);  // no emblem while it's gone
        QCOMPARE(r.emittedOverlays(1), QStringList());
        QTRY_COMPARE(r.d.streamConnectTimes().size(), 2);
        QTRY_COMPARE(r.d.openStreams(), 1);
        r.d.pushEvent(R"({"type":"hello","syncDir":"/home/u/ProtonDrive","mode":"plain"})");
        QTRY_COMPARE(r.spy.size(), 3);
        QCOMPARE(r.emittedOverlays(2), QStringList{QStringLiteral("emblem-protondrive-pinned")});
        QCOMPARE(asked(r.d, "/fm/root"), 2);
    }
    void aChangeWhileTheFolderIsBeingFetchedIsFetchedAgain() {
        Rig r(patient());
        r.d.setReply("/fm/root", rootJson());
        const QByteArray target = statesTarget(kDrive);
        r.d.setReply(target, statesJson(kDrive, {{"a", state("online-only")}}));
        QVERIFY(streamUp(r));
        r.d.hold(target);
        r.model.overlaysFor(in("a"));
        QTRY_COMPARE(asked(r.d, target), 1);
        QSignalSpy changes(&r.client, &DaemonClient::changed);
        r.d.pushEvent(R"({"type":"changed","paths":["/home/u/ProtonDrive/a"],"subtrees":[]})");
        QTRY_COMPARE(changes.size(), 1);
        r.d.release(target);  // the answer made before the change
        r.d.setReply(target, statesJson(kDrive, {{"a", state("downloaded")}}));
        QTRY_COMPARE(asked(r.d, target), 2);
        QTRY_COMPARE(r.spy.size(), 2);
        QCOMPARE(r.emittedOverlays(0), QStringList{kCloud});  // shown meanwhile
        QCOMPARE(r.emittedOverlays(1), QStringList{kLocal});
        QCOMPARE(r.model.overlaysFor(in("a")), QStringList{kLocal});
        QTest::qWait(50);
        QCOMPARE(asked(r.d, target), 2);
    }
    void aResetWhileAFolderIsBeingFetchedIgnoresItsAnswer() {
        Rig r(patient());
        r.d.setReply("/fm/root", rootJson());
        const QByteArray target = statesTarget(kDrive);
        r.d.setReply(target, statesJson(kDrive, {{"a", state("online-only")}}));
        QVERIFY(streamUp(r));
        r.d.hold(target);
        r.model.overlaysFor(in("a"));
        QTRY_COMPARE(asked(r.d, target), 1);
        r.d.pushEvent(R"({"type":"reset","syncDir":"/home/u/ProtonDrive","mode":"plain"})");
        QTRY_COMPARE(asked(r.d, "/fm/root"), 2);
        QTest::qWait(50);
        QCOMPARE(asked(r.d, target), 1);  // still one out for the folder
        r.d.release(target);  // the answer made before the reset
        r.d.setReply(target, statesJson(kDrive, {{"a", state("downloaded")}}));
        QTRY_COMPARE(asked(r.d, target), 2);
        QTRY_COMPARE(r.spy.size(), 1);
        QCOMPARE(r.emittedOverlays(0), QStringList{kLocal});
        QTest::qWait(50);
        QCOMPARE(r.spy.size(), 1);
    }
    // One plugin serves every view (tabs, split panes, the Folders panel): a view asking during a refetch is given
    // nothing, and when the refetch then brings nothing either, the views still showing the old emblem must hear of it
    void anAskDuringARefetchLeavesNoOtherViewWithAnOldEmblem_data() {
        QTest::addColumn<QByteArray>("body");
        QTest::addColumn<int>("status");
        QTest::newRow("the refetch fails") << QByteArray(R"({"error":"busy"})") << 503;
        QTest::newRow("the refetch has no emblem") << statesJson(kDrive, {{"a", QJsonValue::Null}}) << 200;
    }
    void anAskDuringARefetchLeavesNoOtherViewWithAnOldEmblem() {
        QFETCH(QByteArray, body);
        QFETCH(int, status);
        Rig r(patient());
        r.d.setReply("/fm/root", rootJson());
        const QByteArray target = statesTarget(kDrive);
        r.d.setReply(target, statesJson(kDrive, {{"a", state("downloaded")}}));
        QVERIFY(streamUp(r));
        r.model.overlaysFor(in("a"));
        QTRY_COMPARE(r.spy.size(), 1);  // every view shows it
        r.d.setReply(target, body, status);
        r.d.hold(target);
        r.d.pushEvent(R"({"type":"changed","paths":["/home/u/ProtonDrive/a"],"subtrees":[]})");
        QTRY_COMPARE(asked(r.d, target), 2);
        QVERIFY(r.model.overlaysFor(in("a")).isEmpty());  // one view asks again meanwhile
        r.d.release(target);
        QTRY_COMPARE(r.spy.size(), 2);
        QCOMPARE(r.emittedPath(1), in("a"));
        QCOMPARE(r.emittedOverlays(1), QStringList());
    }
    void anAskBetweenAResetAndAnUnmountedRootLeavesNoOtherViewWithAnOldEmblem() {
        Rig r(patient());
        r.d.setReply("/fm/root", rootJson());
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("downloaded")}}));
        QVERIFY(streamUp(r));
        r.model.overlaysFor(in("a"));
        QTRY_COMPARE(r.spy.size(), 1);  // every view shows it
        r.d.setReply("/fm/root", rootJson(kDrive, "virtual", false));
        r.d.hold("/fm/root");
        r.d.pushEvent(R"({"type":"reset","syncDir":"/home/u/ProtonDrive","mode":"virtual"})");
        QTRY_COMPARE(asked(r.d, "/fm/root"), 2);
        QVERIFY(r.model.overlaysFor(in("a")).isEmpty());  // one view asks again before the root is known
        r.d.release("/fm/root");  // not mounted
        QTRY_COMPARE(r.spy.size(), 2);
        QCOMPARE(r.emittedPath(1), in("a"));
        QCOMPARE(r.emittedOverlays(1), QStringList());
    }
    void losingTheStreamTakesTheEmblemsAwayUntilHelloBringsThemBack() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        const QByteArray target = statesTarget(kDrive);
        r.d.setReply(target, statesJson(kDrive, {{"a", state("downloaded")}, {"b", QJsonValue::Null}}));
        QVERIFY(streamUp(r));
        r.model.overlaysFor(in("a"));
        r.model.overlaysFor(in("b"));
        QTRY_COMPARE(r.spy.size(), 1);
        // The daemon goes away: the stream drops and states are refused
        r.d.setReply(target, R"({"error":"gone"})", 503);
        r.d.dropStreams();
        QTRY_COMPARE(r.spy.size(), 2);
        QCOMPARE(r.emittedPath(1), in("a"));
        QCOMPARE(r.emittedOverlays(1), QStringList());
        QVERIFY(r.model.overlaysFor(in("a")).isEmpty());  // asked again: fetched, and refused
        QTRY_COMPARE(asked(r.d, target), 2);
        QTest::qWait(50);
        QCOMPARE(r.spy.size(), 2);  // b had none to take away
        // It comes back and says hello
        r.d.setReply(target, statesJson(kDrive, {{"a", state("downloaded")}, {"b", QJsonValue::Null}}));
        QTRY_COMPARE(r.d.openStreams(), 1);
        r.d.pushEvent(R"({"type":"hello","syncDir":"/home/u/ProtonDrive","mode":"plain"})");
        QTRY_COMPARE(r.spy.size(), 3);
        QCOMPARE(r.emittedPath(2), in("a"));
        QCOMPARE(r.emittedOverlays(2), QStringList{kLocal});
    }
    void withoutAStreamAFolderIsFetchedAgainAfterStaleMs() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("online-only")}}));
        r.model.overlaysFor(in("a"));
        QTRY_COMPARE(r.spy.size(), 1);
        QCOMPARE(r.model.overlaysFor(in("a")), QStringList{kCloud});
        QCOMPARE(asked(r.d, statesTarget(kDrive)), 1);
        QTest::qWait(350);
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("downloaded")}}));
        QCOMPARE(r.model.overlaysFor(in("a")), QStringList{kCloud});  // the stale emblem meanwhile
        QTRY_COMPARE(asked(r.d, statesTarget(kDrive)), 2);
        QTRY_COMPARE(r.spy.size(), 2);
        QCOMPARE(r.emittedOverlays(1), QStringList{kLocal});
    }
    void withAStreamACachedFolderStaysFresh() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        r.d.setReply(statesTarget(kDrive), statesJson(kDrive, {{"a", state("online-only")}}));
        QVERIFY(streamUp(r));
        r.model.overlaysFor(in("a"));
        QTRY_COMPARE(r.spy.size(), 1);
        QTest::qWait(350);
        QCOMPARE(r.model.overlaysFor(in("a")), QStringList{kCloud});
        QTest::qWait(50);
        QCOMPARE(asked(r.d, statesTarget(kDrive)), 1);
    }

    // --- limits ---
    void theCacheKeepsAtMost256FoldersLeastRecentlyUsedFirstOut() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        auto folder = [](int i) { return in(QStringLiteral("d%1").arg(i)); };
        for (int i = 0; i <= 256; ++i) r.d.setReply(statesTarget(folder(i)), statesJson(folder(i), {{"x", state("downloaded")}}));
        QVERIFY(streamUp(r));
        for (int i = 0; i < 256; ++i) r.model.overlaysFor(folder(i) + QStringLiteral("/x"));
        QTRY_COMPARE(r.spy.size(), 256);
        for (int i = 1; i < 256; ++i) QCOMPARE(r.model.overlaysFor(folder(i) + QStringLiteral("/x")), QStringList{kLocal});
        QCOMPARE(r.model.overlaysFor(folder(0) + QStringLiteral("/x")), QStringList{kLocal});  // d0 used last: d1 is the oldest
        r.model.overlaysFor(folder(256) + QStringLiteral("/x"));
        QTRY_COMPARE(r.spy.size(), 257);
        QCOMPARE(r.model.overlaysFor(folder(0) + QStringLiteral("/x")), QStringList{kLocal});
        QCOMPARE(r.model.overlaysFor(folder(2) + QStringLiteral("/x")), QStringList{kLocal});
        QVERIFY(r.model.overlaysFor(folder(1) + QStringLiteral("/x")).isEmpty());  // out
        QTRY_COMPARE(asked(r.d, statesTarget(folder(1))), 2);
        QCOMPARE(asked(r.d, statesTarget(folder(0))), 1);
        QCOMPARE(asked(r.d, statesTarget(folder(2))), 1);
    }
    void trackingKeepsThe20000MostRecentlyAskedItems() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        const QString o = in("O"), a = in("A");
        auto inO = [&](const char *name) { return o + QLatin1Char('/') + QString::fromLatin1(name); };
        auto inA = [&](int i) { return a + QStringLiteral("/f%1").arg(i); };
        r.d.setReply(statesTarget(o), statesJson(o, {{"o0", state("online-only")}, {"o1", state("online-only")}, {"o2", state("online-only")}}));
        r.d.setReply(statesTarget(a), statesJson(a, {{"f0", state("online-only")}, {"f1", state("online-only")}}));
        QVERIFY(streamUp(r));
        for (const char *name : {"o0", "o1", "o2"}) r.model.overlaysFor(inO(name));
        QTRY_COMPARE(r.spy.size(), 3);
        for (int i = 0; i < 19997; ++i) r.model.overlaysFor(inA(i));  // 20,000 now
        QCOMPARE(r.model.overlaysFor(inO("o0")), QStringList{kCloud});  // asked again: the most recent
        for (int i = 19997; i < 20000; ++i) r.model.overlaysFor(inA(i));  // 3 past the limit: o1, o2 and f0 go
        QTRY_COMPARE(r.spy.size(), 5);  // f0 and f1 (f0 still waited for the answer)
        r.d.setReply(statesTarget(o), statesJson(o, {{"o0", state("downloaded")}, {"o1", state("downloaded")}, {"o2", state("downloaded")}}));
        r.d.setReply(statesTarget(a), statesJson(a, {{"f0", state("downloaded")}, {"f1", state("downloaded")}, {"f19999", state("downloaded")}}));
        r.d.pushEvent(R"({"type":"changed","paths":["/home/u/ProtonDrive/O/o0","/home/u/ProtonDrive/O/o1","/home/u/ProtonDrive/O/o2",)"
                      R"("/home/u/ProtonDrive/A/f0","/home/u/ProtonDrive/A/f1","/home/u/ProtonDrive/A/f19999"],"subtrees":[]})");
        QTRY_COMPARE(r.spy.size(), 8);  // those still followed
        QSet<QString> updated;
        for (qsizetype i = 5; i < 8; ++i) {
            updated.insert(r.emittedPath(i));
            QCOMPARE(r.emittedOverlays(i), QStringList{kLocal});
        }
        QCOMPARE(updated, (QSet<QString>{inO("o0"), inA(1), inA(19999)}));
        QTest::qWait(100);
        QCOMPARE(r.spy.size(), 8);  // not o1, o2 or f0
        QCOMPARE(asked(r.d, statesTarget(o)), 2);
        QCOMPARE(asked(r.d, statesTarget(a)), 2);
    }
    void itemsDroppedFromTrackingWhileTheirFolderIsFetchedStillGetTheirEmblem() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        QVERIFY(learnRoot(r));
        const QString a = in("A");
        r.d.setReply(statesTarget(a), statesJson(a, {{"f0", state("downloaded")}, {"f20004", state("downloaded")}}));
        for (int i = 0; i < 20005; ++i) r.model.overlaysFor(a + QStringLiteral("/f%1").arg(i));  // f0..f4 drop out before the answer
        QTRY_VERIFY(r.spy.size() >= 2);
        QTest::qWait(50);
        QHash<QString, QStringList> got;
        for (qsizetype i = 0; i < r.spy.size(); ++i)
            if (!r.emittedOverlays(i).isEmpty()) got.insert(r.emittedPath(i), r.emittedOverlays(i));
        QCOMPARE(got.size(), 2);
        QCOMPARE(got.value(a + QStringLiteral("/f0")), QStringList{kLocal});
        QCOMPARE(got.value(a + QStringLiteral("/f20004")), QStringList{kLocal});
        QCOMPARE(asked(r.d, statesTarget(a)), 1);
    }
    void atMostEightStatesRequestsAreOutAtOnce() {
        Rig r(patient());
        r.d.setReply("/fm/root", rootJson());
        auto folder = [](int i) { return in(QStringLiteral("d%1").arg(i)); };
        for (int i = 0; i < 20; ++i) {
            r.d.setReply(statesTarget(folder(i)), statesJson(folder(i), {{"x", state("downloaded")}}));
            r.d.hold(statesTarget(folder(i)));
        }
        for (int i = 0; i < 20; ++i) r.model.overlaysFor(folder(i) + QStringLiteral("/x"));
        QTRY_COMPARE(statesAsked(r.d), 8);
        QTest::qWait(100);
        QCOMPARE(statesAsked(r.d), 8);
        for (int i = 0; i < 20; ++i) r.d.release(statesTarget(folder(i)));
        QTRY_COMPARE(r.spy.size(), 20);
        QCOMPARE(statesAsked(r.d), 20);
    }

    // --- names ---
    void namesWithSpacesSymbolsAndAccentsGetTheirEmblem() {
        Rig r;
        r.d.setReply("/fm/root", rootJson());
        const QString folder = in(QStringLiteral("My #1"));
        const QString name = QStringLiteral("a b%#?&+é.txt");
        const QByteArray target = "/fm/states?path=/home/u/ProtonDrive/My%20%231";
        r.d.setReply(target, statesJson(folder, {{name, state("downloaded")}}));
        QVERIFY(r.model.overlaysFor(folder + QLatin1Char('/') + name).isEmpty());
        QTRY_COMPARE(r.spy.size(), 1);
        QCOMPARE(r.emittedPath(0), folder + QLatin1Char('/') + name);
        QCOMPARE(r.emittedOverlays(0), QStringList{kLocal});
        QCOMPARE(asked(r.d, target), 1);
    }
};

QTEST_GUILESS_MAIN(TestOverlayModel)
#include "test_overlaymodel.moc"
