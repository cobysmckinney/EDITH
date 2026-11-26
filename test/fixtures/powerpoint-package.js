// A deck with the parts, content types, relationships and extension lists that
// PowerPoint 2013 and later write into an ordinary .pptx.
//
// It was NOT saved by PowerPoint: Office was not available where this was
// written. It is built by hand from ECMA-376 (PresentationML, DrawingML, Open
// Packaging Conventions, Markup Compatibility) and from the extension schemas
// Microsoft publishes for PowerPoint ([MS-PPTX], [MS-ODRAWXML]): the namespaces,
// extension URIs, part names, content types and relationship types below are
// the ones those documents give. The parts themselves are cut down to what a
// reader has to get past; they are not complete enough for PowerPoint to open.
import { docxZip } from './docx-package.js';

const P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const C = 'http://schemas.openxmlformats.org/drawingml/2006/chart';
const MC = 'http://schemas.openxmlformats.org/markup-compatibility/2006';
const P14 = 'http://schemas.microsoft.com/office/powerpoint/2010/main';
const P15 = 'http://schemas.microsoft.com/office/powerpoint/2012/main';
const A14 = 'http://schemas.microsoft.com/office/drawing/2010/main';
const A16 = 'http://schemas.microsoft.com/office/drawing/2014/main';
const THM15 = 'http://schemas.microsoft.com/office/thememl/2012/main';
const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
const OFFICE = 'application/vnd.openxmlformats-officedocument.';
const PML = `${OFFICE}presentationml.`;
const NS = `xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"`;

const relationships = entries => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<Relationships xmlns="${PACKAGE_REL}">${
  entries.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type.includes(':') ? type : `${R}/${type}`}" Target="${target}"/>`).join('')}</Relationships>`;
const xml = body => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n${body}`;

// The identifier PowerPoint 2016 and later give every shape.
const creationId = id => `<a:extLst><a:ext uri="{FF2B5EF4-FFF2-40B4-BE49-F238E27FC236}"><a16:creationId xmlns:a16="${A16}" id="{${id}}"/></a:ext></a:extLst>`;
// The identifier PowerPoint 2010 and later give every slide, layout and master.
const slideId = value => `<p:extLst><p:ext uri="{BB962C8B-B14F-4D97-AF65-F5344CB8AC3E}"><p14:creationId xmlns:p14="${P14}" val="${value}"/></p:ext></p:extLst>`;
const group = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>';
export const textShape = (id, name, text) => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}">${creationId(`00000000-0000-0000-0000-0000000000${id}0`)}</p:cNvPr>` +
  `<p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:spPr/>` +
  `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" dirty="0"/><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
// A transition with a duration: PowerPoint 2010 and later wrap it in alternate
// content, with the plain transition as the fallback for PowerPoint 2007.
export const transition = `<mc:AlternateContent xmlns:mc="${MC}"><mc:Choice xmlns:p14="${P14}" Requires="p14"><p:transition spd="slow" p14:dur="2000"><p:fade/></p:transition></mc:Choice>` +
  '<mc:Fallback><p:transition spd="slow"><p:fade/></p:transition></mc:Fallback></mc:AlternateContent>';
export const slideXml = (shapes, after = '') => xml(`<p:sld ${NS}><p:cSld><p:spTree>${group}${shapes}</p:spTree>${slideId('1000000001')}</p:cSld>` +
  `<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>${after}</p:sld>`);

const picture = '<p:pic><p:nvPicPr><p:cNvPr id="4" name="Picture 3"/><p:cNvPicPr/><p:nvPr/></p:nvPicPr><p:blipFill><a:blip r:embed="rId3">' +
  `<a:extLst><a:ext uri="{28A0092B-C50C-407E-A947-70E740481C1C}"><a14:useLocalDpi xmlns:a14="${A14}" val="0"/></a:ext></a:extLst></a:blip></p:blipFill><p:spPr/></p:pic>`;
const tableCell = text => `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>${text}</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>`;
const table = '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="5" name="Table 4"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
  '<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr firstRow="1"/><a:tblGrid>' +
  `<a:gridCol w="100"><a:extLst><a:ext uri="{9D8B030D-6E8A-4147-A177-3AD203B41FA5}"><a16:colId xmlns:a16="${A16}" val="20000"/></a:ext></a:extLst></a:gridCol><a:gridCol w="100"/></a:tblGrid>` +
  `<a:tr h="100">${tableCell('Region')}${tableCell('Sales')}<a:extLst><a:ext uri="{0D108BD9-81ED-4DB2-BD59-A6C34878D82A}"><a16:rowId xmlns:a16="${A16}" val="10000"/></a:ext></a:extLst></a:tr>` +
  '</a:tbl></a:graphicData></a:graphic></p:graphicFrame>';
const chart = '<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="6" name="Chart 5"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>' +
  `<a:graphic><a:graphicData uri="${C}"><c:chart xmlns:c="${C}" r:id="rId3"/></a:graphicData></a:graphic></p:graphicFrame>`;

const override = (part, type) => `<Override PartName="/${part}" ContentType="${type}"/>`;
const contentTypes = xml(`<Types xmlns="${CONTENT_TYPES}">` +
  '<Default Extension="emf" ContentType="image/x-emf"/><Default Extension="gif" ContentType="image/gif"/><Default Extension="jpeg" ContentType="image/jpeg"/>' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="wmf" ContentType="image/x-wmf"/>' +
  `<Default Extension="xlsx" ContentType="${OFFICE}spreadsheetml.sheet"/><Default Extension="xml" ContentType="application/xml"/>` +
  override('ppt/presentation.xml', `${PML}presentation.main+xml`) +
  override('customXml/itemProps1.xml', `${OFFICE}customXmlProperties+xml`) +
  override('ppt/slideMasters/slideMaster1.xml', `${PML}slideMaster+xml`) +
  override('ppt/slides/slide1.xml', `${PML}slide+xml`) + override('ppt/slides/slide2.xml', `${PML}slide+xml`) +
  override('ppt/notesMasters/notesMaster1.xml', `${PML}notesMaster+xml`) +
  override('ppt/handoutMasters/handoutMaster1.xml', `${PML}handoutMaster+xml`) +
  override('ppt/commentAuthors.xml', `${PML}commentAuthors+xml`) +
  override('ppt/presProps.xml', `${PML}presProps+xml`) + override('ppt/viewProps.xml', `${PML}viewProps+xml`) +
  override('ppt/theme/theme1.xml', `${OFFICE}theme+xml`) + override('ppt/tableStyles.xml', `${PML}tableStyles+xml`) +
  override('ppt/slideLayouts/slideLayout1.xml', `${PML}slideLayout+xml`) +
  override('ppt/theme/theme2.xml', `${OFFICE}theme+xml`) + override('ppt/theme/theme3.xml', `${OFFICE}theme+xml`) +
  override('ppt/notesSlides/notesSlide1.xml', `${PML}notesSlide+xml`) +
  override('ppt/comments/comment1.xml', `${PML}comments+xml`) +
  override('ppt/charts/chart1.xml', `${OFFICE}drawingml.chart+xml`) +
  override('ppt/changesInfos/changesInfo1.xml', 'application/vnd.ms-powerpoint.changesinfo+xml') +
  override('ppt/revisionInfo.xml', 'application/vnd.ms-powerpoint.revisioninfo+xml') +
  override('docProps/core.xml', 'application/vnd.openxmlformats-package.core-properties+xml') +
  override('docProps/app.xml', `${OFFICE}extended-properties+xml`) +
  override('docProps/custom.xml', `${OFFICE}custom-properties+xml`) +
  override('docMetadata/LabelInfo.xml', 'application/vnd.ms-office.classificationlabels+xml') +
  '</Types>');

const theme = name => xml(`<a:theme xmlns:a="${A}" name="${name}"><a:themeElements/><a:objectDefaults/><a:extraClrSchemeLst/>` +
  `<a:extLst><a:ext uri="{05A4C25C-085E-4340-85A3-A5531E510DB2}"><thm15:themeFamily xmlns:thm15="${THM15}" name="${name}" id="{62F939B6-93AF-4DB8-9C6B-D6C7DFDC589F}" vid="{4A3C46E8-61CC-4603-A589-7422A47A8E4A}"/></a:ext></a:extLst></a:theme>`);
const presentation = xml(`<p:presentation ${NS} saveSubsetFonts="1">` +
  '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:notesMasterIdLst><p:notesMasterId r:id="rId4"/></p:notesMasterIdLst>' +
  '<p:handoutMasterIdLst><p:handoutMasterId r:id="rId5"/></p:handoutMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst>' +
  '<p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/><p:defaultTextStyle><a:defPPr><a:defRPr lang="en-US"/></a:defPPr></p:defaultTextStyle>' +
  `<p:extLst><p:ext uri="{521415D9-36F7-43E2-AB2F-B90AF26B5E84}"><p14:sectionLst xmlns:p14="${P14}"><p14:section name="Default Section" id="{0A1B2C3D-0000-4000-8000-000000000001}">` +
  '<p14:sldIdLst><p14:sldId id="256"/><p14:sldId id="257"/></p14:sldIdLst></p14:section></p14:sectionLst></p:ext>' +
  `<p:ext uri="{EFAFB233-063F-42B5-8137-9DF3F51BA10A}"><p15:sldGuideLst xmlns:p15="${P15}"/></p:ext></p:extLst></p:presentation>`);
const presProps = xml(`<p:presentationPr ${NS}><p:extLst>` +
  `<p:ext uri="{E76CE94A-603C-4142-B9EB-6D1370010A27}"><p14:discardImageEditData xmlns:p14="${P14}" val="0"/></p:ext>` +
  `<p:ext uri="{D31A062A-798A-4329-ABDD-BBA856620510}"><p14:defaultImageDpi xmlns:p14="${P14}" val="32767"/></p:ext>` +
  `<p:ext uri="{FD5EFAAD-0ECE-453E-9831-46B23BE46B34}"><p15:chartTrackingRefBased xmlns:p15="${P15}" val="1"/></p:ext></p:extLst></p:presentationPr>`);
const master = (root, id) => xml(`<p:${root} ${NS}><p:cSld><p:spTree>${group}${textShape(2, 'Placeholder 1', 'Click to edit Master text styles')}</p:spTree>${slideId(id)}</p:cSld>` +
  `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/></p:${root}>`);

// Every part of the deck, by name. Tests replace or add parts to vary it.
export const powerpointParts = () => ({
  '[Content_Types].xml': contentTypes,
  '_rels/.rels': relationships([['rId1', 'officeDocument', 'ppt/presentation.xml'],
    ['rId2', `${PACKAGE_REL}/metadata/thumbnail`, 'docProps/thumbnail.jpeg'], ['rId3', `${PACKAGE_REL}/metadata/core-properties`, 'docProps/core.xml'],
    ['rId4', 'extended-properties', 'docProps/app.xml'], ['rId5', 'custom-properties', 'docProps/custom.xml'],
    ['rId6', 'http://schemas.microsoft.com/office/2020/02/relationships/classificationlabels', 'docMetadata/LabelInfo.xml']]),
  'docProps/core.xml': xml('<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties"/>'),
  'docProps/app.xml': xml(`<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Microsoft Office PowerPoint</Application><AppVersion>16.0000</AppVersion></Properties>`),
  'docProps/custom.xml': xml('<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties"/>'),
  'docProps/thumbnail.jpeg': Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
  'docMetadata/LabelInfo.xml': xml('<clbl:labelList xmlns:clbl="http://schemas.microsoft.com/office/2020/mipLabelMetadata"/>'),
  'customXml/item1.xml': xml('<root xmlns="urn:example:document-properties"/>'),
  'customXml/itemProps1.xml': xml('<ds:datastoreItem xmlns:ds="http://schemas.openxmlformats.org/officeDocument/2006/customXml" ds:itemID="{0A1B2C3D-0000-4000-8000-000000000002}"/>'),
  'customXml/_rels/item1.xml.rels': relationships([['rId1', 'customXmlProps', 'itemProps1.xml']]),
  'ppt/presentation.xml': presentation,
  'ppt/_rels/presentation.xml.rels': relationships([['rId1', 'slideMaster', 'slideMasters/slideMaster1.xml'], ['rId2', 'slide', 'slides/slide1.xml'],
    ['rId3', 'slide', 'slides/slide2.xml'], ['rId4', 'notesMaster', 'notesMasters/notesMaster1.xml'], ['rId5', 'handoutMaster', 'handoutMasters/handoutMaster1.xml'],
    ['rId6', 'commentAuthors', 'commentAuthors.xml'], ['rId7', 'presProps', 'presProps.xml'], ['rId8', 'viewProps', 'viewProps.xml'],
    ['rId9', 'theme', 'theme/theme1.xml'], ['rId10', 'tableStyles', 'tableStyles.xml'],
    ['rId11', 'http://schemas.microsoft.com/office/2016/11/relationships/changesInfo', 'changesInfos/changesInfo1.xml'],
    ['rId12', 'http://schemas.microsoft.com/office/2015/10/relationships/revisionInfo', 'revisionInfo.xml'],
    ['rId13', 'customXml', '../customXml/item1.xml']]),
  'ppt/presProps.xml': presProps,
  'ppt/viewProps.xml': xml(`<p:viewPr ${NS}><p:normalViewPr/><p:slideViewPr><p:cSldViewPr snapToGrid="0"><p:cViewPr varScale="1"><p:scale><a:sx n="100" d="100"/><a:sy n="100" d="100"/></p:scale><p:origin x="0" y="0"/></p:cViewPr><p:guideLst/></p:cSldViewPr></p:slideViewPr><p:gridSpacing cx="72008" cy="72008"/></p:viewPr>`),
  'ppt/tableStyles.xml': xml(`<a:tblStyleLst xmlns:a="${A}" def="{5C22544A-7EE6-4342-B048-85BB5C5F2C2A}"/>`),
  'ppt/commentAuthors.xml': xml(`<p:cmAuthorLst ${NS}><p:cmAuthor id="1" name="Reviewer" initials="R" lastIdx="1" clrIdx="0"/></p:cmAuthorLst>`),
  'ppt/revisionInfo.xml': xml('<p1510:revInfo xmlns:p1510="http://schemas.microsoft.com/office/powerpoint/2015/10/main"/>'),
  'ppt/changesInfos/changesInfo1.xml': xml('<pc:chgInfo xmlns:pc="http://schemas.microsoft.com/office/powerpoint/2013/main/command"/>'),
  'ppt/theme/theme1.xml': theme('Office Theme'), 'ppt/theme/theme2.xml': theme('Office Theme'), 'ppt/theme/theme3.xml': theme('Office Theme'),
  'ppt/slideMasters/slideMaster1.xml': master('sldMaster', '1000000002'),
  'ppt/slideMasters/_rels/slideMaster1.xml.rels': relationships([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'], ['rId2', 'theme', '../theme/theme1.xml']]),
  'ppt/slideLayouts/slideLayout1.xml': xml(`<p:sldLayout ${NS} type="title"><p:cSld name="Title Slide"><p:spTree>${group}${textShape(2, 'Title 1', 'Click to edit Master title style')}</p:spTree>${slideId('1000000003')}</p:cSld></p:sldLayout>`),
  'ppt/slideLayouts/_rels/slideLayout1.xml.rels': relationships([['rId1', 'slideMaster', '../slideMasters/slideMaster1.xml']]),
  'ppt/notesMasters/notesMaster1.xml': master('notesMaster', '1000000004'),
  'ppt/notesMasters/_rels/notesMaster1.xml.rels': relationships([['rId1', 'theme', '../theme/theme2.xml']]),
  'ppt/handoutMasters/handoutMaster1.xml': master('handoutMaster', '1000000005'),
  'ppt/handoutMasters/_rels/handoutMaster1.xml.rels': relationships([['rId1', 'theme', '../theme/theme3.xml']]),
  'ppt/slides/slide1.xml': slideXml(textShape(2, 'Title 1', 'Quarterly review') + textShape(3, 'Content Placeholder 2', 'Revenue grew') + picture, transition),
  'ppt/slides/_rels/slide1.xml.rels': relationships([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'], ['rId2', 'notesSlide', '../notesSlides/notesSlide1.xml'],
    ['rId3', 'image', '../media/image1.emf'], ['rId4', 'comments', '../comments/comment1.xml']]),
  'ppt/slides/slide2.xml': slideXml(textShape(2, 'Title 1', 'By region') + table + chart),
  'ppt/slides/_rels/slide2.xml.rels': relationships([['rId1', 'slideLayout', '../slideLayouts/slideLayout1.xml'], ['rId3', 'chart', '../charts/chart1.xml']]),
  'ppt/notesSlides/notesSlide1.xml': xml(`<p:notes ${NS}><p:cSld><p:spTree>${group}${textShape(3, 'Notes Placeholder 2', 'Mention the forecast')}</p:spTree>${slideId('1000000006')}</p:cSld></p:notes>`),
  'ppt/notesSlides/_rels/notesSlide1.xml.rels': relationships([['rId1', 'notesMaster', '../notesMasters/notesMaster1.xml'], ['rId2', 'slide', '../slides/slide1.xml']]),
  'ppt/comments/comment1.xml': xml(`<p:cmLst ${NS}><p:cm authorId="1" dt="2024-01-01T00:00:00.000" idx="1"><p:pos x="10" y="10"/><p:text>Reviewer comment</p:text></p:cm></p:cmLst>`),
  'ppt/charts/chart1.xml': xml(`<c:chartSpace xmlns:c="${C}" xmlns:r="${R}"><c:chart/><c:externalData r:id="rId1"><c:autoUpdate val="0"/></c:externalData></c:chartSpace>`),
  'ppt/charts/_rels/chart1.xml.rels': relationships([['rId1', 'package', '../embeddings/Microsoft_Excel_Worksheet.xlsx']]),
  'ppt/embeddings/Microsoft_Excel_Worksheet.xlsx': Buffer.from('never read'),
  'ppt/media/image1.emf': Buffer.from('never read'),
});
export const powerpointDeck = (change = parts => parts) => {
  const parts = powerpointParts();
  return docxZip(change(parts) ?? parts, { flags: 0x0006 });
};
