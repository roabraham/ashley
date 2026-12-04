{ Modal editor form unit for editing code. }
unit code_editor;

{$mode ObjFPC}{$H+}

interface

uses
  Classes, SysUtils, Forms, Controls, Graphics, Dialogs, Menus, ExtCtrls,
  StdCtrls, SynEdit, SynHighlighterCss;

type

  { TCodeEditor: modal dialog form for editing code. }
  TCodeEditor = class(TForm)
    { Divider bevel separating the editor area from the action buttons. }
    BottomBevel: TBevel;
    { Button that closes the dialog and discards changes. }
    CancelButton: TButton;
    { Top-level main menu bar of the editor form. }
    MainMenu: TMainMenu;
    { Top-level Edit menu containing clipboard, undo, and selection actions. }
    EditMenu: TMenuItem;
    { Main menu item for cutting selected text to the clipboard. }
    CutMenu: TMenuItem;
    { Main menu item for copying selected text to the clipboard. }
    CopyMenu: TMenuItem;
    { Context menu item for cutting selected text to the clipboard. }
    CutPopupMenu: TMenuItem;
    { Context menu item for copying selected text to the clipboard. }
    CopyPopupMenu: TMenuItem;
    { Context menu item for selecting all text in the editor. }
    SelectAllPopupMenu: TMenuItem;
    { Visual separator in the editor context menu. }
    Separator3: TMenuItem;
    { Context menu item for pasting text from the clipboard. }
    PastePopupMenu: TMenuItem;
    { Right-click context menu for the text editor. }
    EditorPopupMenu: TPopupMenu;
    { Main menu item for selecting all text in the editor. }
    SelectAllMenu: TMenuItem;
    { Visual separator before the Select All item in the Edit menu. }
    Separator2: TMenuItem;
    { Main menu item for pasting text from the clipboard. }
    PasteMenu: TMenuItem;
    { Visual separator between Undo and clipboard items in the Edit menu. }
    Separator1: TMenuItem;
    { Main content of code editor window. }
    Content: TSynEdit;
    { CSS format highlighter component. }
    CSSsyntaxHighlighter: TSynCssSyn;
    { Main menu item for undoing the last editing action. }
    UndoMenu: TMenuItem;
    { Button that confirms changes and closes the dialog. }
    OKbutton: TButton;
    { Sets content changed. }
    procedure ContentChange(Sender: TObject);
    { Copies selected text from Content to the clipboard when CopyMenu is clicked. }
    procedure CopyMenuClick(Sender: TObject);
    { Copies selected text from Content to the clipboard when CopyPopupMenu is clicked. }
    procedure CopyPopupMenuClick(Sender: TObject);
    { Cuts selected text from Content to the clipboard when CutMenu is clicked. }
    procedure CutMenuClick(Sender: TObject);
    { Cuts selected text from Content to the clipboard when CutPopupMenu is clicked. }
    procedure CutPopupMenuClick(Sender: TObject);
    { Asks for confirmation on close. }
    procedure FormCloseQuery(Sender: TObject; var CanClose: Boolean);
    { Sets defaults. }
    procedure FormCreate(Sender: TObject);
    { Sets defaults on each activation. }
    procedure FormShow(Sender: TObject);
    { Pastes clipboard content into Content when PasteMenu is clicked. }
    procedure PasteMenuClick(Sender: TObject);
    { Pastes clipboard content into Content when PastePopupMenu is clicked. }
    procedure PastePopupMenuClick(Sender: TObject);
    { Selects all text inside Content when SelectAllMenu is clicked. }
    procedure SelectAllMenuClick(Sender: TObject);
    { Selects all text inside Content when SelectAllPopupMenu is clicked. }
    procedure SelectAllPopupMenuClick(Sender: TObject);
    { Reverts the last change in Content when UndoMenu is clicked. }
    procedure UndoMenuClick(Sender: TObject);
  protected
    { Stores whether the content has been changed. }
    ContentChanged: Boolean;
  end;

var
  { Global instance of the code editor dialog form. }
  CodeEditor: TCodeEditor;

implementation

{$R *.lfm}

{ TCodeEditor }

// Undo last action in Content if available; ignore exceptions safely.
procedure TCodeEditor.UndoMenuClick(Sender: TObject);
begin
  try
    if not(Content.CanUndo) then Exit;
    Content.Undo;
  except
    // Silent skip
  end;
end;

// Cut selected text from Content to the clipboard via main menu.
procedure TCodeEditor.CutMenuClick(Sender: TObject);
begin
  Content.CutToClipboard;
end;

// Cut selected text from Content to the clipboard via context menu.
procedure TCodeEditor.CutPopupMenuClick(Sender: TObject);
begin
  Content.CutToClipboard;
end;

//Confirm form close
procedure TCodeEditor.FormCloseQuery(Sender: TObject; var CanClose: Boolean);
begin
  CanClose := false;
  try
    if not(ContentChanged) then
    begin
      CanClose := true;
      Exit;
    end;
    if ModalResult = mrOk then
    begin
      CanClose := true;
      Exit;
    end;
    if MessageDlg(
      'Confirm close',
      'Close window discarding changes?',
      mtConfirmation,
      [mbYes, mbNo],
      0) = mrYes then CanClose := true;
  except
    on x: Exception do
    begin
      CanClose := true;
      MessageDlg('Error', 'Internal error: ' + x.Message, mtError, [mbOK], 0);
    end;
  end;
end;

// Set defaults
procedure TCodeEditor.FormCreate(Sender: TObject);
begin
  ContentChanged := false;
end;

// Set defaults on each activation
procedure TCodeEditor.FormShow(Sender: TObject);
begin
  ContentChanged := false;
end;

// Paste clipboard text into Content via main menu.
procedure TCodeEditor.PasteMenuClick(Sender: TObject);
begin
  Content.PasteFromClipboard;
end;

// Paste clipboard text into Content via context menu.
procedure TCodeEditor.PastePopupMenuClick(Sender: TObject);
begin
  Content.PasteFromClipboard;
end;

// Select all text in Content via main menu.
procedure TCodeEditor.SelectAllMenuClick(Sender: TObject);
begin
  Content.SelectAll;
end;

// Select all text in Content via context menu.
procedure TCodeEditor.SelectAllPopupMenuClick(Sender: TObject);
begin
  Content.SelectAll;
end;

// Copy selected text from Content to the clipboard via main menu.
procedure TCodeEditor.CopyMenuClick(Sender: TObject);
begin
  Content.CopyToClipboard;
end;

// Set content changed
procedure TCodeEditor.ContentChange(Sender: TObject);
begin
  ContentChanged := true;
end;

// Copy selected text from Content to the clipboard via context menu.
procedure TCodeEditor.CopyPopupMenuClick(Sender: TObject);
begin
  Content.CopyToClipboard;
end;

end.
