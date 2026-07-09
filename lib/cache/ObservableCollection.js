import { DiffSequence } from "meteor/diff-sequence";
import { EJSON } from "meteor/ejson";
import { LocalCollection } from "meteor/minimongo";
import { _ } from "meteor/underscore";
import extractFieldsFromFilters from "./lib/extractFieldsFromFilters";
import fieldProjectionIsExclusion from "./lib/fieldProjectionIsExclusion";
import getChannels from "./lib/getChannels";
import { MongoIDMap } from "./mongoIdMap";

const allowedOptions = [
  "limit",
  "skip",
  "sort",
  "fields",
  "projection",
  "channels",
  "channel",
  "namespace",
  "namespaces",
];

export default class ObservableCollection {
  /**
   * Instantiate the collection
   * @param {*} param
   */
  constructor({ multiplexer, matcher, sorter, cursorDescription }) {
    this.multiplexer = multiplexer;
    this.matcher = matcher;
    this.sorter = sorter;
    this.cursorDescription = cursorDescription;

    this.collectionName = this.cursorDescription.collectionName;
    this.collection = Mongo.getCollection(cursorDescription.collectionName);

    if (!this.collection) {
      throw new Meteor.Error(
        `We could not find the collection instance by name: "${
          this.collectionName
        }", the cursor description was: ${JSON.stringify(cursorDescription)}`
      );
    }
  }

  async setupCollection() {
    // Here we apply the logic of changing the cursor based on the collection-level configuration
    if (this.collection._redisOplog) {
      const { cursor } = this.collection._redisOplog;
      if (cursor) {
        const context = DDP._CurrentPublicationInvocation.get();
        await cursor.call(
          context,
          this.cursorDescription.options,
          this.cursorDescription.selector
        );
      }
    }

    if (!this.collection) {
      throw new Meteor.Error(
        "We could not properly identify the collection by its name: " +
          this.collectionName +
          ". Make sure you added redis-oplog package before any package that instantiates a collection."
      );
    }

    this.cursor = this.collection.find(
      this.cursorDescription.selector,
      this.cursorDescription.options
    );

    this.store = new MongoIDMap();
    this.selector = this.cursorDescription.selector || {};

    if (_.isString(this.selector)) {
      this.selector = { _id: this.selector };
    }

    if (this.cursorDescription.options) {
      this.options = _.pick(this.cursorDescription.options, ...allowedOptions);
    } else {
      this.options = {};
    }

    var fields = this.options.projection || this.options.fields;

    // check for empty projector object and delete.
    if (fields && _.isEmpty(fields)) {
      delete this.options.projection;
      delete this.options.fields;
    }

    if (fields) {
      this.fieldsArray = Object.keys(fields);

      if (!_.isArray(this.fieldsArray)) {
        throw new Meteor.Error(
          'We could not properly extract any fields. "projection" or "fields" must be an object. This was provided: ' +
            JSON.stringify(fields)
        );
      }

      this.projectFieldsOnDoc = LocalCollection._compileProjection(fields);
      this.isFieldsProjectionByExclusion = fieldProjectionIsExclusion(fields);
    }

    this.channels = getChannels(this.collectionName, this.options);
    this.fieldsOfInterest = this._getFieldsOfInterest();
    this.__isInitialized = false;

    var projection = fields || {};
    this._projectionFn = LocalCollection._compileProjection(projection); // Projection function, result of combining important fields for selector and
    // existing fields projection

    this._sharedProjection = this.matcher.combineIntoProjection(projection);
    if (this.sorter) {
      this._sharedProjection = this.sorter.combineIntoProjection(
        this._sharedProjection
      );
    }
    this._sharedProjectionFn = LocalCollection._compileProjection(
      this._sharedProjection
    );

    // skip is not supported by the heap approach: we'd need to track all
    // "skipped" documents to maintain correct ordering (same reason Meteor's
    // native OplogObserveDriver rejects skip queries).
    const isLimitSort = !!(
      this.options.limit &&
      this.options.sort &&
      this.sorter &&
      !this.options.skip
    );
    this._isLimitSort = isLimitSort;

    if (isLimitSort) {
      const heapOpts = { IdMap: LocalCollection._IdMap };
      this._limit = this.options.limit;
      this._comparator = this.sorter.getComparator();
      this._published = new MaxHeap(this._comparator, heapOpts);
      this._unpublishedBuffer = new MinMaxHeap(this._comparator, heapOpts);
      this._safeAppendToBuffer = false;

      // Sort fields must be present in every doc the heap comparator receives.
      // _sharedProjection already includes sort fields (via sorter.combineIntoProjection),
      // so we widen fieldsOfInterest to cover them when there is a field projection.
      if (this.fieldsOfInterest !== true) {
        this.fieldsOfInterest = Object.keys(this._sharedProjection);
      }
    }
  }

  /**
   * Function that checks whether or not the doc matches our filters
   *
   * @param doc
   * @returns {*}
   */
  isEligible(doc) {
    if (this.matcher) {
      return this.matcher.documentMatches(doc).result;
    }

    return true;
  }

  /**
   * @param _id
   * @returns {boolean}
   */
  async isEligibleByDB(_id) {
    if (this.matcher) {
      return !!(await this.collection.findOneAsync(
        Object.assign({}, this.selector, { _id }),
        { fields: { _id: 1 } }
      ));
    }

    return true;
  }

  /**
   * Performs the initial search then puts them into the store.
   */
  async init() {
    if (this.__isInitialized) {
      return; // silently do nothing.
    }

    this.__isInitialized = true;

    if (this._isLimitSort) {
      await this._initLimitSort();
      return;
    }

    let data = await this.cursor.fetchAsync();

    for (const doc of data) {
      await this.add(doc, true);
    }

    // This has too much control over multiplexer..
    this.multiplexer.ready();
  }

  /**
   * Initializes the heap structures for LIMIT_SORT queries.
   * Fetches 2*limit documents: first `limit` go to _published heap + store,
   * the rest go to _unpublishedBuffer.
   * Mirrors Meteor's OplogObserveDriver._runQuery (line 785).
   */
  async _initLimitSort() {
    const docs = await this.collection
      .find(this.selector, {
        ...this.options,
        limit: this._limit * 2,
        fields: this._sharedProjection,
      })
      .fetchAsync();

    for (let i = 0; i < docs.length; i++) {
      const doc = docs[i];
      if (i < this._limit) {
        await this._addPublished(doc._id, doc);
      } else {
        this._unpublishedBuffer.set(doc._id, this._sharedProjectionFn(doc));
      }
    }

    this._safeAppendToBuffer = docs.length < this._limit * 2;
    this.multiplexer.ready();
  }

  // ---------------------------------------------------------------------------
  // Primitive heap methods — mirrors Meteor's OplogObserveDriver (line 222–347)
  // ---------------------------------------------------------------------------

  /**
   * Adds a document to the published set, notifies clients, and handles
   * overflow by demoting the worst published doc to the buffer.
   * Mirrors Meteor's _addPublished (line 222).
   */
  async _addPublished(id, doc) {
    const shared = this._sharedProjectionFn(doc);
    this._published.set(id, shared);
    await this.add(shared);

    if (this._published.size() > this._limit) {
      const overflowId = this._published.maxElementId();
      const overflowDoc = this._published.get(overflowId);

      this._published.remove(overflowId);
      await this.remove(overflowId);

      this._addBuffered(overflowId, overflowDoc);
    }
  }

  /**
   * Removes a document from the published set, notifies clients, then
   * promotes the best buffered doc (if any) or falls back to requery.
   * Mirrors Meteor's _removePublished (line 255).
   */
  async _removePublished(id) {
    this._published.remove(id);
    await this.remove(id);

    if (this._published.size() >= this._limit) {
      return;
    }

    if (!this._unpublishedBuffer.empty()) {
      const nextId = this._unpublishedBuffer.minElementId();
      const nextDoc = this._unpublishedBuffer.get(nextId);
      // Remove manually (not via _removeBuffered) to avoid premature requery
      this._unpublishedBuffer.remove(nextId);
      await this._addPublished(nextId, nextDoc);

      if (this._unpublishedBuffer.empty() && !this._safeAppendToBuffer) {
        await this._fallbackRequeryLimitSort();
      }
      return;
    }

    if (this._safeAppendToBuffer) {
      return;
    }

    await this._fallbackRequeryLimitSort();
  }

  /**
   * Updates a document already in the published set and notifies clients
   * of only the changed fields.
   * Mirrors Meteor's _changePublished (line 306).
   */
  async _changePublished(id, oldDoc, newDoc) {
    const newShared = this._sharedProjectionFn(newDoc);
    this._published.set(id, newShared);
    await this.change(newDoc);
  }

  /**
   * Adds a document to the unpublished buffer (no client notification).
   * Evicts the worst buffered doc if the buffer exceeds the limit.
   * Mirrors Meteor's _addBuffered (line 318).
   */
  _addBuffered(id, doc) {
    this._unpublishedBuffer.set(id, this._sharedProjectionFn(doc));

    if (this._unpublishedBuffer.size() > this._limit) {
      const maxId = this._unpublishedBuffer.maxElementId();
      this._unpublishedBuffer.remove(maxId);
      this._safeAppendToBuffer = false;
    }
  }

  /**
   * Removes a document from the unpublished buffer.
   * Returns true if a requery is needed (buffer empty and not safe to append).
   * Mirrors Meteor's _removeBuffered (line 337).
   */
  _removeBuffered(id) {
    this._unpublishedBuffer.remove(id);
    return !this._unpublishedBuffer.size() && !this._safeAppendToBuffer;
  }

  // ---------------------------------------------------------------------------
  // Fallback requery for LIMIT_SORT — mirrors Meteor's _runQuery + _publishNewResults
  // ---------------------------------------------------------------------------

  /**
   * Full requery that keeps _published heap, _unpublishedBuffer, and store in
   * sync after a buffer-empty event.  Equivalent to Meteor's _pollQuery which
   * fetches 2*limit docs and calls _publishNewResults.
   *
   * Plain requery() only updates this.store via add/remove — it never touches
   * the heaps, so after a bare requery the heaps and store diverge.  This
   * method does one DB round-trip that fixes everything at once.
   */
  async _fallbackRequeryLimitSort() {
    const docs = await this.collection
      .find(this.selector, {
        ...this.options,
        limit: this._limit * 2,
        fields: this._sharedProjection,
      })
      .fetchAsync();

    const newPublished = new MongoIDMap();
    const newBuffer = new MongoIDMap();

    for (let i = 0; i < docs.length; i++) {
      const doc = docs[i];
      const shared = this._sharedProjectionFn(doc);
      if (i < this._limit) {
        newPublished.set(doc._id, shared);
      } else {
        newBuffer.set(doc._id, shared);
      }
    }

    // Remove published docs no longer in the result set
    const idsToRemove = [];
    this._published.forEach((_doc, id) => {
      if (!newPublished.has(id)) {
        idsToRemove.push(id);
      }
    });
    for (const id of idsToRemove) {
      this._published.remove(id);
      await this.remove(id);
    }

    // Add or update docs now in the published set
    const toProcess = [];
    newPublished.forEach((doc, id) => {
      toProcess.push({ id, doc });
    });
    for (const { id, doc } of toProcess) {
      if (!this.store.has(id)) {
        this._published.set(id, doc);
        await this.add(doc);
      } else {
        this._published.set(id, doc);
        await this.change(doc);
      }
    }

    // Rebuild buffer from the second half of the fetch
    this._unpublishedBuffer.clear();
    const bufferEntries = [];
    newBuffer.forEach((doc, id) => {
      bufferEntries.push({ id, doc });
    });
    for (const { id, doc } of bufferEntries) {
      this._unpublishedBuffer.set(id, doc);
    }

    this._safeAppendToBuffer = docs.length < this._limit * 2;
  }

  // ---------------------------------------------------------------------------
  // Composite heap methods — mirrors Meteor's OplogObserveDriver (line 351–505)
  // ---------------------------------------------------------------------------

  /**
   * Called when a new document joins the matching result set.
   * Decides whether it goes to published, buffer, or is dropped.
   * Mirrors Meteor's _addMatching (line 351).
   */
  async _addMatching(doc) {
    const id = doc._id;
    const limit = this._limit;
    const comparator = this._comparator;

    const maxPublished =
      this._published.size() > 0
        ? this._published.get(this._published.maxElementId())
        : null;

    const maxBuffered =
      this._unpublishedBuffer.size() > 0
        ? this._unpublishedBuffer.get(this._unpublishedBuffer.maxElementId())
        : null;

    const toPublish =
      this._published.size() < limit ||
      (maxPublished && comparator(doc, maxPublished) < 0);

    const canAppendToBuffer =
      !toPublish &&
      this._safeAppendToBuffer &&
      this._unpublishedBuffer.size() < limit;

    const canInsertIntoBuffer =
      !toPublish && maxBuffered && comparator(doc, maxBuffered) <= 0;

    if (toPublish) {
      await this._addPublished(id, doc);
    } else if (canAppendToBuffer || canInsertIntoBuffer) {
      this._addBuffered(id, doc);
    } else {
      this._safeAppendToBuffer = false;
    }
  }

  /**
   * Called when a document leaves the matching result set.
   * Mirrors Meteor's _removeMatching (line 399).
   */
  async _removeMatching(id) {
    if (this._published.has(id)) {
      await this._removePublished(id);
    } else if (this._unpublishedBuffer.has(id)) {
      const needsRequery = this._removeBuffered(id);
      if (needsRequery) {
        await this._fallbackRequeryLimitSort();
      }
    }
  }

  /**
   * Called when a document that may be in published or buffer is updated.
   * Handles all 6 transition cases (matches/doesn't match × published/buffered/uncached).
   * Mirrors Meteor's _handleDoc (line 412).
   */
  async _handleDocChange(id, newDoc) {
    const matchesNow = this.isEligible(newDoc);
    const publishedBefore = this._published.has(id);
    const bufferedBefore = this._unpublishedBuffer.has(id);
    const cachedBefore = publishedBefore || bufferedBefore;

    // Dal 1: new document enters the matching set
    if (matchesNow && !cachedBefore) {
      await this._addMatching(newDoc);
      return;
    }

    // Dal 2: document leaves the matching set
    if (cachedBefore && !matchesNow) {
      await this._removeMatching(id);
      return;
    }

    // Dals 3 & 4: document stays in the matching set but may move
    if (cachedBefore && matchesNow) {
      const comparator = this._comparator;

      if (publishedBefore) {
        // Dal 3: was in published
        const oldDoc = this._published.get(id);
        const minBuffered =
          this._unpublishedBuffer.size() > 0
            ? this._unpublishedBuffer.get(
                this._unpublishedBuffer.minElementId()
              )
            : null;

        const staysInPublished =
          !this._limit ||
          this._unpublishedBuffer.size() === 0 ||
          comparator(newDoc, minBuffered) <= 0;

        if (staysInPublished) {
          await this._changePublished(id, oldDoc, newDoc);
        } else {
          await this._removePublished(id);

          // _removePublished may have triggered _fallbackRequeryLimitSort which
          // already placed this doc back into published or buffer.  If so, stop
          // here — Meteor solves this with a SwitchedToQuery exception; we use
          // a post-call guard instead.
          if (this._published.has(id) || this._unpublishedBuffer.has(id)) {
            return;
          }

          const maxBuffered =
            this._unpublishedBuffer.size() > 0
              ? this._unpublishedBuffer.get(
                  this._unpublishedBuffer.maxElementId()
                )
              : null;
          const toBuffer =
            this._safeAppendToBuffer ||
            (maxBuffered && comparator(newDoc, maxBuffered) <= 0);

          if (toBuffer) {
            this._addBuffered(id, newDoc);
          } else {
            this._safeAppendToBuffer = false;
          }
        }
      } else if (bufferedBefore) {
        // Dal 4: was in buffer
        // Remove manually to avoid triggering requery prematurely
        this._unpublishedBuffer.remove(id);

        const maxPublished =
          this._published.size() > 0
            ? this._published.get(this._published.maxElementId())
            : null;

        const maxBuffered =
          this._unpublishedBuffer.size() > 0
            ? this._unpublishedBuffer.get(
                this._unpublishedBuffer.maxElementId()
              )
            : null;

        const toPublish = maxPublished && comparator(newDoc, maxPublished) < 0;

        const staysInBuffer =
          (!toPublish && this._safeAppendToBuffer) ||
          (!toPublish &&
            maxBuffered &&
            comparator(newDoc, maxBuffered) <= 0);

        if (toPublish) {
          await this._addPublished(id, newDoc);
        } else if (staysInBuffer) {
          this._unpublishedBuffer.set(id, this._sharedProjectionFn(newDoc));
        } else {
          this._safeAppendToBuffer = false;
          if (this._unpublishedBuffer.empty()) {
            await this._fallbackRequeryLimitSort();
          }
        }
      }
    }
  }

  /**
   * @param docId
   * @returns {boolean}
   */
  contains(docId) {
    return this.store.has(docId);
  }

  /**
   * @param doc {Object}
   * @param safe {Boolean} If this is set to true, it assumes that the object is cleaned
   */
  async add(doc, safe = false) {
    if (this._isLimitSort) {
      const storeDoc = this._sharedProjectionFn(doc);
      this.store.set(doc._id, storeDoc);
      await this.multiplexer.added(doc._id, this._projectionFn(doc));
      return;
    }

    if (!safe) {
      if (this.fieldsArray) {
        // projection function clones the document already.
        doc = this.projectFieldsOnDoc(doc);
      } else {
        doc = EJSON.clone(doc);
      }
    }

    this.store.set(doc._id, doc);
    await this.multiplexer.added(doc._id, doc);
  }

  /**
   * We use this method when we receive updates for a document that is not yet in the observable collection store
   * @param docId
   */
  async addById(docId) {
    const { limit, skip, ...cleanedOptions } = this.options;
    const doc = await this.collection.findOneAsync(
      { _id: docId },
      cleanedOptions
    );

    this.store.set(docId, doc);

    if (doc) {
      await this.multiplexer.added(doc._id, doc);
    }
  }

  /**
   * Sends over the wire only the top fields of changes, because DDP client doesnt do deep merge.
   *
   * @param {object} doc
   * @param {array} modifiedFields
   */
  async change(doc, modifiedFields) {
    const docId = doc._id;
    const oldDoc = this.store.get(docId);
    if (oldDoc == null) {
      return;
    }

    this.store.set(docId, this._sharedProjectionFn(doc));

    var projectedNew = this._projectionFn(doc);
    var projectedOld = this._projectionFn(oldDoc);

    var changed = DiffSequence.makeChangedFields(projectedNew, projectedOld);

    if (!_.isEmpty(changed)) {
      await this.multiplexer.changed(docId, changed);
    }
  }

  /**
   * @param docId string
   * @param modifier object
   * @param topLevelFields array
   * @private
   */
  async changeSynthetic(docId, modifier, topLevelFields) {
    if (!this.store.has(docId)) {
      return;
    }

    let storedDoc = this.store.get(docId);
    let oldDoc = EJSON.clone(storedDoc);

    LocalCollection._modify(storedDoc, modifier);

    var changed = DiffSequence.makeChangedFields(storedDoc, oldDoc);

    await this.multiplexer.changed(docId, changed);
  }

  /**
   * @param docId
   */
  async remove(docId) {
    const doc = this.store.pop(docId);
    if (doc != null) {
      await this.multiplexer.removed(docId, doc);
    }
  }

  /**
   * Clears the store
   */
  clearStore() {
    this.store.clear();
  }

  /**
   * Returns whether the limit of allowed documents is reached
   * based on the selector options
   */
  isLimitReached() {
    if (this.options.limit) {
      const size = this.store.size();
      return size >= this.options.limit;
    }

    return false;
  }

  /**
   * Used at initialization
   *
   * Creates and stores the fields specified in fields & filters
   * If by any chance there are no fields specified, we return true
   *
   * @private
   * @return {true|object}
   */
  _getFieldsOfInterest() {
    const fields = this.options.projection || this.options.fields;

    if (!fields) {
      return true;
    }

    // if you have some fields excluded (high chances you don't, but we query for all fields either way)
    // because it can get very tricky with future subscribers that may need some fields
    if (this.isFieldsProjectionByExclusion) {
      return true;
    }

    // if we have options, we surely have fields array
    let fieldsArray = this.fieldsArray.slice();
    if (Object.keys(this.selector).length > 0) {
      fieldsArray = _.union(
        fieldsArray,
        extractFieldsFromFilters(this.selector)
      );
    }

    return fieldsArray;
  }
}
